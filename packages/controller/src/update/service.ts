import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { hostname as osHostname } from "node:os";
import { dirname } from "node:path";
import type Docker from "dockerode";
import type { PublicUpdateStatus } from "@dldc/deployer-api";
import type { DockerAuthStore } from "../docker/auth.ts";
import {
  UPDATE_CONTAINER_PREFIX,
  UPDATE_ID_LABEL,
  UPDATE_LABEL,
} from "../docker/container-labels.ts";
import { UpdateConflictError, UpdateLaunchError, UpdateUnavailableError } from "./errors.ts";
import { createReleaseChecker, type ReleaseChecker, type ReleaseCheckOutcome } from "./registry.ts";
import { UpdateStore, type UpdateRecord } from "./store.ts";
import { isAtLeastRelease, isNewerRelease, TRUSTED_CONTROLLER_REPOSITORY } from "./version.ts";

export interface UpdateServiceConfig {
  rootDir: string;
  dockerSocket: string;
  dockerConfigPath: string;
  controllerContainer: string;
  updateDisabled: boolean;
  updateCheckIntervalMs: number;
  updateHealthTimeoutMs: number;
  controllerVersion: string;
}

export interface UpdateServiceOptions {
  docker: Docker;
  config: UpdateServiceConfig;
  dockerAuth?: DockerAuthStore;
  checker?: ReleaseChecker;
  store?: UpdateStore;
  hasActiveRuns?: () => boolean | Promise<boolean>;
  hostname?: () => string;
  now?: () => number;
  idFactory?: () => string;
  fetch?: typeof fetch;
  healthPollMs?: number;
}

export interface UpdateService {
  status(): Promise<PublicUpdateStatus>;
  start(): Promise<PublicUpdateStatus>;
  /** True while start() is validating/launching and deploys must wait. */
  blocksDeploys(): boolean;
  isUpdateInProgress(): Promise<boolean>;
  recoverInterruptedUpdate(): Promise<UpdateRecord>;
}

interface ManagedContainerInfo {
  info: Docker.ContainerInspectInfo;
  image: string;
}

type Availability =
  | { enabled: true; managed: ManagedContainerInfo }
  | { enabled: false; reason: string };

/**
 * Controller self-update orchestration.
 *
 * Status reads combine the build version, cached registry release lookup and
 * persisted update record. Starting an update validates the target against the
 * fixed trusted repository, refuses while a deploy run or another update is
 * active, persists the `updating` state and launches a detached helper
 * container using the current controller image with the `update-worker`
 * command.
 */
export function createUpdateService(options: UpdateServiceOptions): UpdateService {
  const { docker, config } = options;
  const store = options.store ?? new UpdateStore(config.rootDir);
  const now = options.now ?? Date.now;
  const checker =
    options.checker ??
    createReleaseChecker({
      ...(options.dockerAuth === undefined ? {} : { dockerAuth: options.dockerAuth }),
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      now,
      intervalMs: config.updateCheckIntervalMs,
    });
  const hostname = options.hostname ?? osHostname;
  const idFactory = options.idFactory ?? randomUUID;
  let starting = false;

  async function inspectAvailability(): Promise<Availability> {
    if (config.updateDisabled) {
      return {
        enabled: false,
        reason: "Self-update is disabled by DEPLOYER_UPDATE_DISABLED.",
      };
    }

    let info: Docker.ContainerInspectInfo;
    try {
      info = await docker.getContainer(config.controllerContainer).inspect();
    } catch (error) {
      if (isNotFound(error)) {
        return {
          enabled: false,
          reason: `Self-update is only available when running as the managed "${config.controllerContainer}" container.`,
        };
      }
      return {
        enabled: false,
        reason: `Docker is unavailable for self-update: ${errorMessage(error)}`,
      };
    }

    const labels = info.Config?.Labels ?? {};
    if (labels["com.deployer.managed"] !== "true") {
      return {
        enabled: false,
        reason: `Self-update requires the managed "${config.controllerContainer}" container (label com.deployer.managed=true).`,
      };
    }

    const currentHostname = hostname();
    const containerHostname = typeof info.Config?.Hostname === "string" ? info.Config.Hostname : "";
    if (
      currentHostname === "" ||
      (info.Id !== currentHostname &&
        !info.Id.startsWith(currentHostname) &&
        containerHostname !== currentHostname)
    ) {
      return {
        enabled: false,
        reason: `Self-update is only available when running inside the managed "${config.controllerContainer}" Docker container.`,
      };
    }

    const image = info.Config?.Image;
    if (typeof image !== "string" || image.trim() === "") {
      return {
        enabled: false,
        reason: `Could not determine the image of the managed "${config.controllerContainer}" container.`,
      };
    }

    return { enabled: true, managed: { info, image } };
  }

  function statusFromRecord(
    record: UpdateRecord,
    availability: Availability,
    check?: ReleaseCheckOutcome,
  ): PublicUpdateStatus {
    const latestVersion = availability.enabled ? (check?.latestVersion ?? null) : null;
    return {
      currentVersion: config.controllerVersion,
      latestVersion,
      updateAvailable:
        availability.enabled &&
        latestVersion !== null &&
        isNewerRelease(config.controllerVersion, latestVersion),
      enabled: availability.enabled,
      disabledReason: availability.enabled ? null : availability.reason,
      state: record.status,
      fromVersion: record.fromVersion,
      toVersion: record.toVersion,
      startedAt: record.startedAt,
      finishedAt: record.finishedAt,
      error: record.error,
      rolledBack: record.rolledBack,
      checkedAt: availability.enabled ? (check?.checkedAt ?? null) : null,
      checkError: availability.enabled ? (check?.error ?? null) : null,
    };
  }

  async function reconcileInterruptedUpdate(): Promise<UpdateRecord> {
    let record = await store.read();
    if (record.status !== "updating" || record.updateId === null) return record;

    let helpers: Docker.ContainerInfo[];
    try {
      helpers = await docker.listContainers({
        all: true,
        filters: { label: [`${UPDATE_ID_LABEL}=${record.updateId}`] },
      });
    } catch {
      // Docker unavailable: leave the updating state for a later read.
      return record;
    }
    if (helpers.length > 0) return record;

    // Give the helper's final atomic write a chance to land before treating
    // its disappearance as an interrupted run.
    record = await store.read();
    if (record.status !== "updating" || record.updateId === null) return record;

    const finishedAt = new Date(now()).toISOString();
    if (record.toVersion !== null && isAtLeastRelease(config.controllerVersion, record.toVersion)) {
      return await store.finish(record.updateId, {
        status: "succeeded",
        finishedAt,
        error: null,
        rolledBack: false,
      });
    }
    return await store.finish(record.updateId, {
      status: "failed",
      finishedAt,
      error: `update helper exited before completing; controller version is ${config.controllerVersion}`,
      rolledBack: record.fromVersion !== null && config.controllerVersion === record.fromVersion,
    });
  }

  return {
    async status() {
      let [record, availability] = await Promise.all([store.read(), inspectAvailability()]);
      if (record.status === "updating" && !starting) {
        record = await reconcileInterruptedUpdate().catch((error: unknown) => {
          console.error("could not reconcile interrupted controller update", error);
          return record;
        });
      }
      if (!availability.enabled) {
        return statusFromRecord(record, availability);
      }
      const check = await checker.latestRelease();
      return statusFromRecord(record, availability, check);
    },

    async start() {
      if (config.updateDisabled) {
        throw new UpdateUnavailableError("Self-update is disabled by DEPLOYER_UPDATE_DISABLED.");
      }
      if (starting) {
        throw new UpdateConflictError("a controller update is already in progress");
      }
      // Reserve the controller before the first await so a deploy that starts
      // concurrently observes the in-progress update (and vice versa).
      const activeRuns = options.hasActiveRuns?.();
      if (typeof activeRuns === "boolean" && activeRuns) {
        throw new UpdateConflictError(
          "cannot update the controller while a deploy run is running; wait for it to finish",
        );
      }
      starting = true;
      try {
        if (activeRuns !== undefined && typeof activeRuns !== "boolean" && (await activeRuns)) {
          throw new UpdateConflictError(
            "cannot update the controller while a deploy run is running; wait for it to finish",
          );
        }

        const availability = await inspectAvailability();
        if (!availability.enabled) {
          throw new UpdateUnavailableError(availability.reason);
        }

        const record = await store.read();
        if (record.status === "updating") {
          throw new UpdateConflictError("a controller update is already in progress");
        }
        if (
          typeof activeRuns !== "boolean" &&
          options.hasActiveRuns !== undefined &&
          (await options.hasActiveRuns())
        ) {
          throw new UpdateConflictError(
            "cannot update the controller while a deploy run is running; wait for it to finish",
          );
        }

        const check = await checker.latestRelease({ force: true });
        if (check.error !== null) {
          throw new UpdateUnavailableError(`could not check for updates: ${check.error}`);
        }
        const latestVersion = check.latestVersion;
        if (latestVersion === null) {
          throw new UpdateUnavailableError(
            `no published release found for ${TRUSTED_CONTROLLER_REPOSITORY}`,
          );
        }
        if (!isNewerRelease(config.controllerVersion, latestVersion)) {
          throw new UpdateConflictError(
            `deployer ${config.controllerVersion} is already up to date`,
          );
        }

        const updateId = idFactory();
        const helperName = `${UPDATE_CONTAINER_PREFIX}${updateId}`;
        const fromVersion = config.controllerVersion;
        const startedAt = new Date(now()).toISOString();
        await store.begin({ updateId, fromVersion, toVersion: latestVersion, startedAt });

        try {
          await launchHelper({
            docker,
            config,
            managed: availability.managed,
            updateId,
            helperName,
            targetVersion: latestVersion,
            fromVersion,
            healthPollMs: options.healthPollMs ?? 1_000,
          });
        } catch (error) {
          const message = `could not launch update helper: ${errorMessage(error)}`;
          await store.finish(updateId, {
            status: "failed",
            finishedAt: new Date(now()).toISOString(),
            error: message,
            rolledBack: false,
          });
          throw new UpdateLaunchError(message);
        }

        const updating: UpdateRecord = {
          status: "updating",
          updateId,
          fromVersion,
          toVersion: latestVersion,
          startedAt,
          finishedAt: null,
          error: null,
          rolledBack: null,
        };
        return statusFromRecord(updating, availability, check);
      } finally {
        starting = false;
      }
    },

    blocksDeploys() {
      return starting;
    },

    async isUpdateInProgress() {
      try {
        return (await store.read()).status === "updating";
      } catch (error) {
        console.error("could not read controller update state", error);
        return false;
      }
    },

    recoverInterruptedUpdate: reconcileInterruptedUpdate,
  };
}

interface LaunchHelperInput {
  docker: Docker;
  config: UpdateServiceConfig;
  managed: ManagedContainerInfo;
  updateId: string;
  helperName: string;
  targetVersion: string;
  fromVersion: string;
  healthPollMs: number;
}

async function launchHelper(input: LaunchHelperInput): Promise<void> {
  const { docker, config, managed, updateId, helperName, targetVersion, fromVersion } = input;
  const oldInfo = managed.info;
  const oldHostConfig = oldInfo.HostConfig ?? {};
  const hostConfig = buildHelperHostConfig(oldHostConfig, config);

  const env = [
    `DEPLOYER_DATA_DIR=${config.rootDir}`,
    `DOCKER_SOCKET=${config.dockerSocket}`,
    `DEPLOYER_DOCKER_CONFIG=${config.dockerConfigPath}`,
    `DEPLOYER_UPDATE_ID=${updateId}`,
    `DEPLOYER_UPDATE_TARGET_VERSION=${targetVersion}`,
    `DEPLOYER_UPDATE_FROM_VERSION=${fromVersion}`,
    `DEPLOYER_UPDATE_CONTAINER_NAME=${config.controllerContainer}`,
    `DEPLOYER_UPDATE_HELPER_NAME=${helperName}`,
    `DEPLOYER_UPDATE_HEALTH_TIMEOUT_MS=${String(config.updateHealthTimeoutMs)}`,
    `DEPLOYER_UPDATE_HEALTH_POLL_MS=${String(input.healthPollMs)}`,
  ];

  let helper: Docker.Container | undefined;
  try {
    helper = await docker.createContainer({
      name: helperName,
      Image: managed.image,
      Entrypoint: ["node"],
      Cmd: ["dist/main.mjs", "update-worker"],
      Env: env,
      Labels: {
        [UPDATE_LABEL]: "true",
        [UPDATE_ID_LABEL]: updateId,
      },
      Tty: false,
      HostConfig: hostConfig,
    });
    await helper.start();
  } catch (error) {
    if (helper !== undefined) {
      await helper.remove({ force: true }).catch(() => undefined);
    }
    throw error;
  }
}

function buildHelperHostConfig(
  oldHostConfig: Docker.HostConfig,
  config: UpdateServiceConfig,
): Docker.HostConfig {
  const binds = Array.isArray(oldHostConfig.Binds)
    ? oldHostConfig.Binds.filter((entry): entry is string => typeof entry === "string")
    : [];
  const mounts = Array.isArray(oldHostConfig.Mounts)
    ? oldHostConfig.Mounts.map((mount) => ({ ...mount }))
    : [];

  const hasTarget = (target: string): boolean =>
    binds.some((bind) => bindTarget(bind) === target) ||
    mounts.some((mount) => mount.Target === target);

  const addBind = (source: string, target: string, mode: string): void => {
    if (hasTarget(target)) return;
    binds.push(`${source}:${target}:${mode}`);
  };

  addBind(config.dockerSocket, config.dockerSocket, "rw");
  addBind(config.rootDir, config.rootDir, "rw");

  if (!hasTarget(config.dockerConfigPath)) {
    const configDir = dirname(config.dockerConfigPath);
    if (configDir !== "/" && configDir !== "." && !hasTarget(configDir) && existsSync(configDir)) {
      addBind(configDir, configDir, "ro");
    }
  }

  // Avoid duplicating a mount target already covered by a bind.
  const bindTargets = new Set(
    binds.map(bindTarget).filter((target): target is string => target !== null),
  );
  const filteredMounts = mounts.filter(
    (mount) => !bindTargets.has(typeof mount.Target === "string" ? mount.Target : ""),
  );

  return {
    Binds: binds,
    ...(filteredMounts.length > 0 ? { Mounts: filteredMounts } : {}),
    NetworkMode: "none",
    AutoRemove: true,
    RestartPolicy: { Name: "no" },
  };
}

function bindTarget(bind: string): string | null {
  const parts = bind.split(":");
  if (parts.length >= 2 && parts[1] !== undefined && parts[1] !== "") return parts[1];
  return null;
}

function isNotFound(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const dockerError = error as {
    statusCode?: number;
    json?: { message?: string };
    reason?: string;
    message?: string;
  };
  if (dockerError.statusCode === 404) return true;
  const text = dockerError.json?.message ?? dockerError.reason ?? dockerError.message ?? "";
  return /\bnot found\b|\bno such container\b/i.test(text);
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return String(error);
}
