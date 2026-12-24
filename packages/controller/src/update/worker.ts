import { resolve } from "node:path";
import type Docker from "dockerode";
import { createDockerAuthStore, type DockerAuthStore } from "../docker/auth.ts";
import { createDockerClient } from "../docker/client.ts";
import { pullImageWithAuth } from "../docker/images.ts";
import { isDockerNotFound, removeContainerIfPresent } from "./cleanup.ts";
import {
  ControllerReplacementError,
  replaceControllerContainer,
  type ReplaceControllerOptions,
  type ReplaceControllerResult,
} from "./replace.ts";
import type { UpdateStore } from "./store.ts";
import { UpdateStore as DefaultUpdateStore } from "./store.ts";
import { controllerImageForVersion, parseReleaseTag } from "./version.ts";

const DEFAULT_HEALTH_TIMEOUT_MS = 120_000;
const DEFAULT_HEALTH_POLL_MS = 1_000;

export interface UpdateWorkerConfig {
  rootDir: string;
  dockerSocket: string;
  dockerConfigPath: string;
  updateId: string;
  targetVersion: string;
  fromVersion: string | null;
  containerName: string;
  helperName: string;
  helperId: string | null;
  healthTimeoutMs: number;
  healthPollMs: number;
}

export interface UpdateWorkerResult {
  ok: boolean;
  error: string | null;
  rolledBack: boolean;
  warning: string | null;
}

export interface RunUpdateWorkerOptions {
  env?: NodeJS.ProcessEnv;
  docker?: Docker;
  dockerAuth?: DockerAuthStore;
  store?: UpdateStore;
  replace?: (options: ReplaceControllerOptions) => Promise<ReplaceControllerResult>;
  now?: () => number;
}

export interface VerifyControllerReplacementOptions {
  docker: Docker;
  /** Immutable ID returned for the newly created replacement container. */
  containerId: string;
  containerName: string;
  targetImage: string;
}

export function loadUpdateWorkerConfig(env: NodeJS.ProcessEnv = process.env): UpdateWorkerConfig {
  const updateId = requiredEnv(env, "DEPLOYER_UPDATE_ID");
  const targetVersion = requiredEnv(env, "DEPLOYER_UPDATE_TARGET_VERSION");
  if (parseReleaseTag(targetVersion) === null) {
    throw new Error(`invalid target version ${JSON.stringify(targetVersion)}`);
  }
  const fromVersion = env.DEPLOYER_UPDATE_FROM_VERSION?.trim() || null;
  const rootDir = resolve(env.DEPLOYER_DATA_DIR?.trim() || ".deployer");
  const dockerSocket = env.DOCKER_SOCKET?.trim() || "/var/run/docker.sock";
  const dockerConfigPath = env.DEPLOYER_DOCKER_CONFIG?.trim() || "/root/.docker/config.json";
  const containerName = env.DEPLOYER_UPDATE_CONTAINER_NAME?.trim() || "deployer-controller";
  const helperName = env.DEPLOYER_UPDATE_HELPER_NAME?.trim() || `deployer-update-${updateId}`;
  const helperId = env.DEPLOYER_UPDATE_HELPER_ID?.trim() || null;

  return {
    rootDir,
    dockerSocket,
    dockerConfigPath,
    updateId,
    targetVersion,
    fromVersion,
    containerName,
    helperName,
    helperId,
    healthTimeoutMs: parsePositive(
      env.DEPLOYER_UPDATE_HEALTH_TIMEOUT_MS,
      DEFAULT_HEALTH_TIMEOUT_MS,
      "DEPLOYER_UPDATE_HEALTH_TIMEOUT_MS",
    ),
    healthPollMs: parsePositive(
      env.DEPLOYER_UPDATE_HEALTH_POLL_MS,
      DEFAULT_HEALTH_POLL_MS,
      "DEPLOYER_UPDATE_HEALTH_POLL_MS",
    ),
  };
}

/**
 * Entry point for the detached updater (`main.mjs update-worker`).
 *
 * This command is launched from the *target* controller image by the
 * first-stage bootstrap helper, so the replacement logic always belongs to the
 * version being installed. The helper survives the controller being stopped
 * and replaced. It verifies the replacement by immutable ID before recording
 * success, and never removes the previous controller until verification
 * passes.
 */
export async function runUpdateWorker(
  options: RunUpdateWorkerOptions = {},
): Promise<UpdateWorkerResult> {
  const config = loadUpdateWorkerConfig(options.env ?? process.env);
  const store = options.store ?? new DefaultUpdateStore(config.rootDir);
  const docker = options.docker ?? createDockerClient(config.dockerSocket);
  const dockerAuth = options.dockerAuth ?? createDockerAuthStore(config.dockerConfigPath);
  const replace = options.replace ?? replaceControllerContainer;
  const now = options.now ?? Date.now;

  let outcome: UpdateWorkerResult = { ok: false, error: null, rolledBack: false, warning: null };
  try {
    const targetImage = controllerImageForVersion(config.targetVersion);
    await pullImageWithAuth(docker, targetImage, dockerAuth.authForImage(targetImage));
    const replacement = await replace({
      docker,
      containerName: config.containerName,
      targetImage,
      previousContainerName: `${config.containerName}-previous-${config.updateId.slice(0, 8)}`,
      healthTimeoutMs: config.healthTimeoutMs,
      healthPollMs: config.healthPollMs,
      deferPreviousCleanup: true,
    });

    try {
      await verifyControllerReplacement({
        docker,
        containerId: replacement.containerId,
        containerName: replacement.containerName,
        targetImage: replacement.targetImage,
      });
    } catch (verificationError) {
      const message = `replacement verification failed: ${errorMessage(verificationError)}`;
      let rolledBack = false;
      let recovery: string;
      try {
        await replacement.rollback();
        rolledBack = true;
        recovery = "rolled back to previous controller container";
      } catch (rollbackError) {
        recovery = `rollback failed: ${errorMessage(rollbackError)}`;
      }
      throw new ControllerReplacementError(`${message}; ${recovery}`, rolledBack);
    }

    const previousCleanup = await replacement.cleanupPrevious();
    let warning: string | null = null;
    if (previousCleanup.error !== null) {
      warning = `replacement controller was verified, but removing previous controller container ${replacement.previousContainerId} failed: ${previousCleanup.error}`;
      console.error(warning);
    }

    await store.finish(config.updateId, {
      status: "succeeded",
      finishedAt: new Date(now()).toISOString(),
      error: warning,
      rolledBack: false,
    });
    outcome = { ok: true, error: null, rolledBack: false, warning };
  } catch (error) {
    const rolledBack = error instanceof ControllerReplacementError ? error.rolledBack : false;
    const message = errorMessage(error);
    await store
      .finish(config.updateId, {
        status: "failed",
        finishedAt: new Date(now()).toISOString(),
        error: message,
        rolledBack,
      })
      .catch((storeError: unknown) => {
        console.error("could not persist update failure state", storeError);
      });
    console.error(`controller update failed: ${message}`);
    outcome = { ok: false, error: message, rolledBack, warning: null };
  }

  // AutoRemove also cleans the helper on exit. The explicit removal resolves
  // the helper to its immutable ID and ignores 404/409 so racing AutoRemove is
  // not reported as an update failure.
  const cleanupWarning = await cleanupHelperContainer(docker, config);
  if (cleanupWarning !== null) {
    console.error(cleanupWarning);
    outcome = {
      ...outcome,
      warning: outcome.warning === null ? cleanupWarning : `${outcome.warning}; ${cleanupWarning}`,
    };
  }
  return outcome;
}

/** Verify the replacement controller after it has started and become healthy. */
export async function verifyControllerReplacement(
  options: VerifyControllerReplacementOptions,
): Promise<Docker.ContainerInspectInfo> {
  const { docker, containerId, containerName, targetImage } = options;
  let info: Docker.ContainerInspectInfo;
  try {
    info = await docker.getContainer(containerId).inspect();
  } catch (error) {
    throw new Error(
      `could not inspect replacement controller container ${containerId}: ${errorMessage(error)}`,
    );
  }
  if (info.Id !== containerId) {
    throw new Error(
      `replacement controller container identity mismatch: expected ${containerId}, got ${String(info.Id)}`,
    );
  }
  if (typeof info.Name === "string" && info.Name !== "") {
    const actualName = info.Name.startsWith("/") ? info.Name.slice(1) : info.Name;
    if (actualName !== containerName) {
      throw new Error(
        `replacement controller container name mismatch: expected ${containerName}, got ${actualName}`,
      );
    }
  }
  const actualImage = typeof info.Config?.Image === "string" ? info.Config.Image : "";
  if (actualImage !== targetImage) {
    throw new Error(
      `replacement controller container image mismatch: expected ${targetImage}, got ${actualImage === "" ? "unknown" : actualImage}`,
    );
  }
  const state = info.State;
  if (state?.Running !== true) {
    const status = typeof state?.Status === "string" ? state.Status : "unknown";
    const exitCode =
      state?.ExitCode === undefined || state.ExitCode === null
        ? ""
        : `, exit code ${String(state.ExitCode)}`;
    throw new Error(
      `replacement controller container ${containerId} is not running (status ${status}${exitCode})`,
    );
  }
  const health = state.Health;
  if (health !== undefined && health.Status !== "healthy") {
    throw new Error(
      `replacement controller container ${containerId} is not healthy (health ${String(health.Status ?? "unknown")})`,
    );
  }
  return info;
}

async function cleanupHelperContainer(
  docker: Docker,
  config: UpdateWorkerConfig,
): Promise<string | null> {
  let ref = config.helperId ?? config.helperName;
  if (config.helperId === null) {
    const handle = docker.getContainer(config.helperName);
    if (typeof handle.inspect === "function") {
      try {
        const info = await handle.inspect();
        if (typeof info.Id === "string" && info.Id.trim() !== "") ref = info.Id;
      } catch (error) {
        if (isDockerNotFound(error)) return null;
      }
    }
  }
  const removal = await removeContainerIfPresent(docker, ref, { ignoreConflict: true });
  if (removal.error === null) return null;
  const detail = removal.error === null ? "" : `: ${removal.error}`;
  return `could not remove update helper container ${config.helperName}${detail}`;
}

function requiredEnv(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (value === undefined || value === "") {
    throw new Error(`${name} is required for the update helper`);
  }
  return value;
}

function parsePositive(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`Invalid ${name}=${JSON.stringify(raw)}`);
  }
  return value;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return String(error);
}
