import type Docker from "dockerode";
import { removeContainerIfPresent as removeDockerContainerIfPresent } from "./cleanup.ts";

const DEFAULT_HEALTH_TIMEOUT_MS = 120_000;
const DEFAULT_HEALTH_POLL_MS = 1_000;

export class ControllerReplacementError extends Error {
  /** True when the previous container was restored and started again. */
  readonly rolledBack: boolean;

  constructor(message: string, rolledBack: boolean) {
    super(message);
    this.name = "ControllerReplacementError";
    this.rolledBack = rolledBack;
  }
}

export interface PreviousContainerCleanupResult {
  removed: boolean;
  alreadyAbsent: boolean;
  ignoredConflict: boolean;
  error: string | null;
}

export interface ReplaceControllerResult {
  /** Immutable ID of the newly created controller container. */
  containerId: string;
  containerName: string;
  targetImage: string;
  /** Immutable ID of the previous controller container. */
  previousContainerId: string;
  previousContainerName: string;
  /** Set when cleanup ran before this result was returned. */
  previousCleanup: PreviousContainerCleanupResult | null;
  /** Remove the previous controller container by its immutable ID. */
  cleanupPrevious(): Promise<PreviousContainerCleanupResult>;
  /** Remove the new container and restore/start the previous one by IDs. */
  rollback(): Promise<void>;
}

export interface ReplaceControllerOptions {
  docker: Docker;
  /** Container name to replace (usually `deployer-controller`). */
  containerName: string;
  /** Already-pulled target image (`ghcr.io/etienne-dldc/deployer:<version>`). */
  targetImage: string;
  /** Temporary name used for the old container while the replacement starts. */
  previousContainerName?: string;
  healthTimeoutMs?: number;
  healthPollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /**
   * Keep the previous controller container aside instead of removing it after
   * the new container becomes healthy. Call `cleanupPrevious()` after the
   * caller has independently verified the replacement, or `rollback()` to
   * restore the previous controller safely.
   */
  deferPreviousCleanup?: boolean;
}

interface NetworkEndpoint {
  name: string;
  aliases: string[];
  primary: boolean;
  ipamConfig?: Docker.IPAMConfig;
}

interface OldContainerSnapshot {
  id: string;
  networks: NetworkEndpoint[];
  config: Record<string, unknown>;
  hostConfig: Docker.HostConfig;
}

/**
 * Replace the running controller container with a new image while preserving
 * its configuration, and roll back to the old container if the replacement
 * fails to start or become healthy.
 *
 * Sequence: stop old -> rename old aside -> free custom network endpoints ->
 * create/connect/start new -> wait for Docker health -> remove old. Any failure
 * removes the new container, restores the old name, starts the old container
 * and restores its network attachments before throwing a marked error.
 */
export async function replaceControllerContainer(
  options: ReplaceControllerOptions,
): Promise<ReplaceControllerResult> {
  const { docker, containerName, targetImage } = options;
  const healthTimeoutMs = options.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;
  const healthPollMs = options.healthPollMs ?? DEFAULT_HEALTH_POLL_MS;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;

  const inspectedContainer = docker.getContainer(containerName);
  const oldInfo = await inspectedContainer.inspect();
  // Docker container handles resolve the name/ID they were created with on
  // every request. Re-resolve the old container by its immutable ID so rename,
  // removal and rollback can never target the replacement created under the
  // original name.
  const oldContainer = docker.getContainer(oldInfo.Id);
  const snapshot = snapshotOldContainer(oldInfo, containerName);
  const previousName = options.previousContainerName ?? `${containerName}-previous`;

  // Build the replacement request before touching the running container so a
  // configuration error cannot stop the controller.
  const createOptions = buildReplacementCreateOptions(snapshot, containerName, targetImage);

  let stoppedOld = false;
  let renamedOld = false;
  let newContainerId: string | undefined;
  let newContainer: Docker.Container | undefined;
  let rolledBack = false;
  const disconnectedNetworks: NetworkEndpoint[] = [];

  async function cleanupPrevious(): Promise<PreviousContainerCleanupResult> {
    return await removeDockerContainerIfPresent(docker, oldInfo.Id);
  }

  async function rollback(): Promise<void> {
    if (rolledBack) return;
    if (newContainerId !== undefined) {
      const removal = await removeDockerContainerIfPresent(docker, newContainerId);
      if (removal.error !== null) {
        throw new Error(
          `could not remove replacement controller container ${newContainerId}: ${removal.error}`,
        );
      }
    }
    if (renamedOld) {
      await oldContainer.rename({ name: containerName });
    }
    if (stoppedOld) {
      const current = await oldContainer.inspect().catch(() => null);
      if (current === null || current.State?.Running !== true) {
        await oldContainer.start().catch((startError: unknown) => {
          if (!isStatus(startError, 304)) throw startError;
        });
      }
    }
    const stillDisconnected = disconnectedNetworks.length > 0 ? snapshot.networks : [];
    await connectMissingNetworks(docker, snapshot.id, oldContainer, stillDisconnected);
    rolledBack = true;
  }

  function buildResult(
    previousCleanup: PreviousContainerCleanupResult | null,
  ): ReplaceControllerResult {
    if (newContainerId === undefined) {
      throw new Error("replacement controller container ID is missing");
    }
    return {
      containerId: newContainerId,
      containerName,
      targetImage,
      previousContainerId: oldInfo.Id,
      previousContainerName: previousName,
      previousCleanup,
      cleanupPrevious,
      rollback,
    };
  }

  try {
    if (oldInfo.State?.Running === true) {
      await oldContainer.stop({ t: 30 }).catch((error: unknown) => {
        if (!isStatus(error, 304)) throw error;
      });
    }
    stoppedOld = true;

    await oldContainer.rename({ name: previousName });
    renamedOld = true;

    await disconnectCustomNetworks(docker, snapshot.id, snapshot.networks, disconnectedNetworks);

    const created = await docker.createContainer(createOptions);
    newContainerId = createdContainerId(created);
    // Use the immutable container ID for every operation on the replacement.
    newContainer = docker.getContainer(newContainerId);
    await connectExtraNetworks(docker, newContainerId, snapshot.networks, snapshot.id);

    await newContainer.start();
    await waitForHealthy(newContainer, {
      timeoutMs: healthTimeoutMs,
      pollMs: healthPollMs,
      sleep,
      now,
    });

    if (options.deferPreviousCleanup === true) {
      return buildResult(null);
    }

    // The replacement is healthy: old container cleanup is best effort. A
    // cleanup error should not undo a successful update, but it is returned
    // (and logged) instead of being silently masked.
    const cleanup = await cleanupPrevious();
    if (cleanup.error !== null) {
      console.error(
        `could not remove previous controller container ${previousName} (${oldInfo.Id})`,
        cleanup.error,
      );
    }
    return buildResult(cleanup);
  } catch (error) {
    const originalMessage = errorMessage(error);
    const touchedOld = stoppedOld || renamedOld || newContainerId !== undefined;
    if (!touchedOld) {
      throw new ControllerReplacementError(originalMessage, false);
    }

    let rollbackError: string | null = null;
    try {
      await rollback();
    } catch (rollbackCaught: unknown) {
      rollbackError = errorMessage(rollbackCaught);
    }

    if (rollbackError !== null) {
      throw new ControllerReplacementError(
        `${originalMessage}; rollback failed: ${rollbackError}`,
        false,
      );
    }
    throw new ControllerReplacementError(
      `${originalMessage}; rolled back to previous controller container`,
      true,
    );
  }
}

function createdContainerId(container: Docker.Container): string {
  const id = typeof container.id === "string" ? container.id.trim() : "";
  if (id === "") {
    throw new Error("Docker did not return an ID for the replacement controller container");
  }
  return id;
}

function snapshotOldContainer(
  info: Docker.ContainerInspectInfo,
  containerName: string,
): OldContainerSnapshot {
  const hostConfig = cloneJson(info.HostConfig ?? {}) as Docker.HostConfig;
  const networkMode = typeof hostConfig.NetworkMode === "string" ? hostConfig.NetworkMode : "";
  if (networkMode.startsWith("container:")) {
    throw new ControllerReplacementError(
      `container ${JSON.stringify(containerName)} uses container network mode, which self-update cannot preserve`,
      false,
    );
  }

  const rawNetworks =
    info.NetworkSettings?.Networks === undefined
      ? {}
      : (info.NetworkSettings.Networks as Record<string, unknown>);
  const names = Object.keys(rawNetworks);
  const primaryName = primaryNetworkName(networkMode, names);
  const networks: NetworkEndpoint[] = names.map((name) => {
    const raw = rawNetworks[name];
    const record = isRecord(raw) ? raw : {};
    const aliases = Array.isArray(record.Aliases)
      ? record.Aliases.filter((alias): alias is string => typeof alias === "string")
      : [];
    return {
      name,
      aliases,
      primary: name === primaryName,
      ...(isRecord(record.IPAMConfig)
        ? { ipamConfig: record.IPAMConfig as Docker.IPAMConfig }
        : {}),
    };
  });

  return {
    id: info.Id,
    networks,
    config: (isRecord(info.Config) ? info.Config : {}) as Record<string, unknown>,
    hostConfig,
  };
}

function primaryNetworkName(networkMode: string, networkNames: string[]): string {
  if (networkMode === "" || networkMode === "default" || networkMode === "bridge") {
    return "bridge";
  }
  if (networkMode === "host" || networkMode === "none") return networkMode;
  if (networkNames.includes(networkMode)) return networkMode;
  return networkNames[0] ?? "bridge";
}

function buildReplacementCreateOptions(
  snapshot: OldContainerSnapshot,
  containerName: string,
  targetImage: string,
): Docker.ContainerCreateOptions {
  const config = snapshot.config;
  const hostConfig = cloneJson(snapshot.hostConfig) as Record<string, unknown>;
  normalizeHostMounts(hostConfig);

  const primary = snapshot.networks.find((network) => network.primary);
  const networkingConfig =
    primary !== undefined && isUserDefinedNetwork(primary)
      ? {
          EndpointsConfig: {
            [primary.name]: endpointConfigForNew(primary, snapshot.id),
          },
        }
      : undefined;

  const create: Docker.ContainerCreateOptions = {
    name: containerName,
    Image: targetImage,
    HostConfig: hostConfig as Docker.HostConfig,
  };

  if (typeof config.User === "string" && config.User !== "") create.User = config.User;
  if (isRecord(config.ExposedPorts) && Object.keys(config.ExposedPorts).length > 0) {
    create.ExposedPorts = config.ExposedPorts as { [port: string]: {} };
  }
  if (isRecord(config.Volumes) && Object.keys(config.Volumes).length > 0) {
    create.Volumes = config.Volumes as { [volume: string]: {} };
  }
  if (typeof config.Tty === "boolean") create.Tty = config.Tty;
  if (typeof config.OpenStdin === "boolean") create.OpenStdin = config.OpenStdin;
  if (typeof config.StdinOnce === "boolean") create.StdinOnce = config.StdinOnce;
  if (Array.isArray(config.Env)) {
    create.Env = config.Env.filter((entry): entry is string => typeof entry === "string");
  }
  if (Array.isArray(config.Cmd)) {
    create.Cmd = config.Cmd.filter((entry): entry is string => typeof entry === "string");
  }
  if (Array.isArray(config.Entrypoint) && config.Entrypoint.length > 0) {
    create.Entrypoint = config.Entrypoint.filter(
      (entry): entry is string => typeof entry === "string",
    );
  } else if (typeof config.Entrypoint === "string" && config.Entrypoint !== "") {
    create.Entrypoint = config.Entrypoint;
  }
  if (typeof config.WorkingDir === "string" && config.WorkingDir !== "") {
    create.WorkingDir = config.WorkingDir;
  }
  if (isRecord(config.Labels)) {
    const labels: Record<string, string> = {};
    for (const [key, value] of Object.entries(config.Labels)) {
      if (typeof value === "string") labels[key] = value;
    }
    create.Labels = labels;
  }
  if (isRecord(config.Healthcheck)) {
    create.Healthcheck = config.Healthcheck as Docker.HealthConfig;
  }
  if (typeof config.StopSignal === "string" && config.StopSignal !== "") {
    create.StopSignal = config.StopSignal;
  }
  if (typeof config.StopTimeout === "number") {
    create.StopTimeout = config.StopTimeout;
  }
  if (networkingConfig !== undefined) {
    create.NetworkingConfig = networkingConfig;
  }

  return create;
}

function normalizeHostMounts(hostConfig: Record<string, unknown>): void {
  // Inspect output can include both legacy Binds and structured Mounts for the
  // same target. Passing both duplicates the mount at create time.
  const binds = Array.isArray(hostConfig.Binds)
    ? hostConfig.Binds.filter((entry): entry is string => typeof entry === "string")
    : [];
  const mounts = Array.isArray(hostConfig.Mounts) ? hostConfig.Mounts : [];
  if (binds.length === 0 || mounts.length === 0) return;

  const bindTargets = new Set<string>();
  for (const bind of binds) {
    const parts = bind.split(":");
    if (parts.length >= 2) bindTargets.add(parts[1]!);
  }
  const filtered = mounts.filter((mount) => {
    if (!isRecord(mount) || typeof mount.Target !== "string") return true;
    return !bindTargets.has(mount.Target);
  });
  if (filtered.length === 0) delete hostConfig.Mounts;
  else hostConfig.Mounts = filtered;
}

function isUserDefinedNetwork(endpoint: NetworkEndpoint): boolean {
  return (
    endpoint.name !== "bridge" &&
    endpoint.name !== "host" &&
    endpoint.name !== "none" &&
    !endpoint.name.startsWith("container:")
  );
}

function endpointConfigForNew(
  endpoint: NetworkEndpoint,
  oldContainerId: string,
): Docker.EndpointSettings {
  const oldIdShort = oldContainerId.slice(0, 12);
  const aliases = endpoint.aliases.filter(
    (alias) => alias !== oldContainerId && alias !== oldIdShort,
  );
  return {
    ...(aliases.length > 0 ? { Aliases: aliases } : {}),
    ...(endpoint.ipamConfig === undefined ? {} : { IPAMConfig: endpoint.ipamConfig }),
  };
}

function endpointConfigForOld(endpoint: NetworkEndpoint): Docker.EndpointSettings {
  return {
    ...(endpoint.aliases.length > 0 ? { Aliases: [...endpoint.aliases] } : {}),
    ...(endpoint.ipamConfig === undefined ? {} : { IPAMConfig: endpoint.ipamConfig }),
  };
}

async function disconnectCustomNetworks(
  docker: Docker,
  containerId: string,
  networks: NetworkEndpoint[],
  disconnected: NetworkEndpoint[],
): Promise<void> {
  for (const network of networks) {
    if (!isUserDefinedNetwork(network)) continue;
    try {
      await docker.getNetwork(network.name).disconnect({ Container: containerId, Force: true });
      disconnected.push(network);
    } catch (error) {
      if (isNotConnected(error)) continue;
      throw error;
    }
  }
}

async function connectExtraNetworks(
  docker: Docker,
  containerId: string,
  networks: NetworkEndpoint[],
  oldContainerId: string,
): Promise<void> {
  for (const network of networks) {
    if (network.primary) continue;
    if (!isUserDefinedNetwork(network)) continue;
    await docker.getNetwork(network.name).connect({
      Container: containerId,
      EndpointConfig: endpointConfigForNew(network, oldContainerId),
    });
  }
}

async function connectMissingNetworks(
  docker: Docker,
  containerId: string,
  container: Docker.Container,
  networks: NetworkEndpoint[],
): Promise<void> {
  if (networks.length === 0) return;
  const current = await container.inspect().catch(() => null);
  const attached = new Set(
    current === null
      ? []
      : Object.keys((current.NetworkSettings?.Networks ?? {}) as Record<string, unknown>),
  );
  for (const network of networks) {
    if (!isUserDefinedNetwork(network) || attached.has(network.name)) continue;
    await docker.getNetwork(network.name).connect({
      Container: containerId,
      EndpointConfig: endpointConfigForOld(network),
    });
  }
}

interface HealthWaitOptions {
  timeoutMs: number;
  pollMs: number;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

async function waitForHealthy(
  container: Docker.Container,
  options: HealthWaitOptions,
): Promise<void> {
  const deadline = options.now() + options.timeoutMs;
  let runningWithoutHealthPolls = 0;

  for (;;) {
    let info: Docker.ContainerInspectInfo;
    try {
      info = await container.inspect();
    } catch (error) {
      throw new Error(`could not inspect replacement container: ${errorMessage(error)}`);
    }
    const state = info.State;
    if (state?.Running !== true) {
      if (state?.Status === "exited" || state?.Status === "dead") {
        throw new Error(
          `replacement container stopped before becoming healthy (exit code ${String(state.ExitCode ?? "unknown")})`,
        );
      }
    } else {
      const health = state.Health;
      if (health !== undefined) {
        if (health.Status === "healthy") return;
        if (health.Status === "unhealthy") {
          const detail = lastHealthOutput(health);
          throw new Error(
            `replacement container reported unhealthy${detail === null ? "" : `: ${detail}`}`,
          );
        }
      } else {
        runningWithoutHealthPolls += 1;
        if (runningWithoutHealthPolls >= 2) return;
      }
    }

    if (options.now() >= deadline) {
      throw new Error(
        `replacement container did not become healthy within ${String(options.timeoutMs)}ms`,
      );
    }
    await options.sleep(options.pollMs);
  }
}

function lastHealthOutput(
  health: NonNullable<Docker.ContainerInspectInfo["State"]["Health"]>,
): string | null {
  const last = health.Log[health.Log.length - 1];
  if (last === undefined) return null;
  const output = last.Output.trim();
  return output === "" ? null : output.slice(0, 300);
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  if (isRecord(error)) {
    const json = isRecord(error.json) ? error.json : undefined;
    if (typeof json?.message === "string") return json.message;
    if (typeof error.message === "string") return error.message;
  }
  return String(error);
}

function isStatus(error: unknown, status: number): boolean {
  return isRecord(error) && error.statusCode === status;
}

function isNotConnected(error: unknown): boolean {
  return /\bnot connected\b/i.test(errorMessage(error));
}
