import type {
  ContainerSpec,
  ContainerTaskSpec,
  HealthConfig,
  MountSettings,
  NetworkAttachmentConfig,
  PortConfig,
  ServiceSpec,
  TaskRestartPolicy,
  UpdateConfig as SwarmUpdateConfig,
} from "dockerode";
import { join } from "node:path";
import type {
  EnvVar,
  HealthCheck,
  Label,
  RestartPolicy,
  ServiceConfig,
  ServiceMount,
  ServiceNetwork,
  ServicePort,
  UpdateConfig,
} from "@dldc/deployer-sdk";
import {
  canonicalHealthCheck,
  canonicalRestartPolicy,
  canonicalStopGracePeriodMs,
  canonicalUpdateConfig,
  msToNs,
  nsToMs,
} from "./defaults.ts";
import { serviceFilesDirectory, serviceFileHostName, type ServiceFileMount } from "./files.ts";
import {
  effectiveServiceLogging,
  fromSwarmLogDriver,
  resolveLoggingDefaults,
  toSwarmLogDriver,
  validateServiceLogging,
  type LoggingDefaults,
} from "./logging.ts";

/**
 * Labels under this prefix are deployer metadata. They are written by the
 * controller (secret references, logical config names, ...) and stripped from
 * `fromSwarm`, so deploy code never sees or sets them.
 */
export const RESERVED_LABEL_PREFIX = "com.deployer.";

/**
 * Docker's Swarm API spells the ContainerSpec healthcheck field `Healthcheck`
 * (lowercase `c`), both on writes and in inspect responses. Docker accepts
 * `HealthCheck` because Go's JSON decoder is case-insensitive, but inspect
 * always returns `Healthcheck`, so using the wrong case makes live specs look
 * different from desired specs on every deploy. `@types/dockerode` currently
 * declares `ContainerSpec.HealthCheck`, so model the canonical field here.
 */
type SwarmContainerSpec = ContainerSpec & {
  Healthcheck?: HealthConfig;
};

/** Read Docker's canonical `Healthcheck`, falling back to legacy `HealthCheck`. */
function readSwarmHealthcheck(containerSpec: ContainerSpec): HealthConfig | undefined {
  const swarmContainerSpec = containerSpec as SwarmContainerSpec;
  return swarmContainerSpec.Healthcheck ?? swarmContainerSpec.HealthCheck;
}

export interface SwarmSpecOptions {
  /** Root data directory; used with `serviceName` to locate stored files. */
  rootDir?: string;
  serviceName?: string;
  /** Absolute directory holding controller-owned files for this service. */
  filesDirectory?: string;
  /** Directory prefix used to strip managed file mounts in `fromSwarm`. */
  managedFilesDirectory?: string;
  /** Explicit host mount sources keyed by target (overrides path derivation). */
  fileMounts?: readonly ServiceFileMount[];
  /**
   * Map live Swarm network attachment targets (network IDs) to canonical
   * network names. Used by `fromSwarm`; unknown targets are preserved as-is.
   */
  networkNames?: Readonly<Record<string, string>>;
  /** Effective controller default log rotation for services without overrides. */
  loggingDefaults?: Partial<LoggingDefaults>;
}

/**
 * Convert the deployer's canonical config into a Swarm service spec.
 *
 * Every managed field is written from the config: `update` is a full
 * replacement of the managed subset, not a merge. Optional fields that are
 * absent stay absent so an inspect and the desired config compare cleanly.
 *
 * `command` maps to `ContainerSpec.Args`, like Compose and `docker run`: it
 * replaces the image's CMD and keeps its ENTRYPOINT. Writing `ContainerSpec.Command`
 * instead would replace the ENTRYPOINT, which is not what "command" means for
 * images that ship one (`exec: "--port": not found`).
 */
export function toSwarm(config: ServiceConfig, options: SwarmSpecOptions = {}): ServiceSpec {
  const env = toMap(config.env, "env var");
  const labels = toMap(config.labels, "label");

  for (const name of Object.keys(labels)) {
    if (name.startsWith(RESERVED_LABEL_PREFIX)) {
      throw new Error(
        `labels starting with "${RESERVED_LABEL_PREFIX}" are reserved for the deployer (got "${name}")`,
      );
    }
  }

  const containerSpec: SwarmContainerSpec = { Image: config.image };

  if (config.command !== undefined && config.command.length > 0) {
    containerSpec.Args = [...config.command];
  }
  if (Object.keys(env).length > 0) {
    containerSpec.Env = Object.keys(env)
      .sort()
      .map((name) => `${name}=${env[name]}`);
  }

  const mounts = toSwarmMounts(config, options);
  if (mounts.length > 0) {
    containerSpec.Mounts = mounts.map(toMountSettings);
  }

  if (config.healthcheck !== undefined) {
    containerSpec.Healthcheck = toHealthConfig(config.healthcheck);
  }
  if (config.stopGracePeriodMs !== undefined) {
    containerSpec.StopGracePeriod = msToNs(config.stopGracePeriodMs);
  }

  const loggingDefaults = resolveLoggingDefaults(options.loggingDefaults);
  validateServiceLogging(config.logging);
  const effectiveLogging = effectiveServiceLogging(config.logging, loggingDefaults);
  const taskTemplate: ContainerTaskSpec = {
    ContainerSpec: containerSpec,
    LogDriver: toSwarmLogDriver(effectiveLogging),
  };

  if (config.networks !== undefined && config.networks.length > 0) {
    taskTemplate.Networks = config.networks.map(toNetworkAttachment);
  }
  if (config.restart !== undefined) {
    const restart = canonicalRestartPolicy(config.restart);
    if (restart !== undefined) taskTemplate.RestartPolicy = toRestartPolicy(restart);
  }

  const spec: ServiceSpec = {
    TaskTemplate: taskTemplate,
    Mode: { Replicated: { Replicas: config.replicas } },
  };

  if (Object.keys(labels).length > 0) {
    spec.Labels = labels;
  }
  if (config.ports !== undefined && config.ports.length > 0) {
    spec.EndpointSpec = {
      Ports: config.ports
        .map(toPortConfig)
        .sort((a, b) => (a.TargetPort ?? 0) - (b.TargetPort ?? 0)),
    };
  }
  if (config.update !== undefined) {
    spec.UpdateConfig = toSwarmUpdateConfig(config.update);
  }
  if (config.rollback !== undefined) {
    spec.RollbackConfig = toSwarmUpdateConfig(config.rollback);
  }

  return spec;
}

/**
 * Convert a live Swarm spec back into the deployer's canonical config.
 *
 * Docker defaults, empty arrays and ordering are absorbed here so deploy code
 * compares its own type with its own type. Deployer metadata and derived file
 * mounts are removed.
 */
export function fromSwarm(spec: ServiceSpec, options: SwarmSpecOptions = {}): ServiceConfig {
  const taskSpec = spec.TaskTemplate;
  const containerSpec =
    taskSpec && "ContainerSpec" in taskSpec ? taskSpec.ContainerSpec : undefined;
  if (!taskSpec || !containerSpec) {
    throw new Error("service spec has no TaskTemplate.ContainerSpec");
  }

  const config: ServiceConfig = {
    image: containerSpec.Image ?? "",
    replicas: spec.Mode?.Replicated?.Replicas ?? 1,
  };

  const command = containerSpec.Args;
  if (command !== undefined && command.length > 0) {
    config.command = [...command];
  }

  const env = fromMap(containerSpec.Env, "env var");
  if (Object.keys(env).length > 0) {
    config.env = sortedEnv(env);
  }

  const labels = spec.Labels ?? {};
  const userLabels: Label[] = Object.entries(labels)
    .filter(([name]) => !name.startsWith(RESERVED_LABEL_PREFIX))
    .map(([name, value]) => ({ name, value }));
  if (userLabels.length > 0) {
    config.labels = userLabels.sort(byName);
  }

  const ports = spec.EndpointSpec?.Ports;
  if (ports !== undefined && ports.length > 0) {
    config.ports = ports
      .map((port) => ({ target: port.TargetPort ?? 0, published: port.PublishedPort ?? 0 }))
      .sort((a, b) => a.target - b.target || a.published - b.published);
  }

  if (taskSpec.Networks !== undefined && taskSpec.Networks.length > 0) {
    const networkNames = options.networkNames;
    const networks = taskSpec.Networks.filter(
      (network): network is NetworkAttachmentConfig & { Target: string } =>
        typeof network.Target === "string" && network.Target !== "",
    ).map((network) => fromNetworkAttachment(network, networkNames));
    if (networks.length > 0) config.networks = networks;
  }

  const managedFilesDirectory = resolveManagedFilesDirectory(options);
  const mounts = (containerSpec.Mounts ?? []).filter(
    (mount) => !isManagedFileMountSource(mount.Source, managedFilesDirectory),
  );
  if (mounts.length > 0) {
    config.mounts = mounts.map(fromMountSettings);
  }

  const healthConfig = readSwarmHealthcheck(containerSpec);
  if (healthConfig !== undefined) {
    const healthcheck = fromHealthConfig(healthConfig);
    if (healthcheck !== undefined) config.healthcheck = healthcheck;
  }

  if (containerSpec.StopGracePeriod !== undefined) {
    const stopGracePeriodMs = canonicalStopGracePeriodMs(nsToMs(containerSpec.StopGracePeriod));
    if (stopGracePeriodMs !== undefined) config.stopGracePeriodMs = stopGracePeriodMs;
  }

  if (taskSpec.RestartPolicy !== undefined) {
    const restart = canonicalRestartPolicy(fromRestartPolicy(taskSpec.RestartPolicy));
    if (restart !== undefined) config.restart = restart;
  }

  const logging = fromSwarmLogDriver(
    taskSpec.LogDriver,
    resolveLoggingDefaults(options.loggingDefaults),
  );
  if (logging !== undefined) config.logging = logging;

  if (spec.UpdateConfig !== undefined) {
    const update = fromSwarmUpdateConfig(spec.UpdateConfig);
    if (update !== undefined) config.update = update;
  }
  if (spec.RollbackConfig !== undefined) {
    const rollback = fromSwarmUpdateConfig(spec.RollbackConfig);
    if (rollback !== undefined) config.rollback = rollback;
  }

  return config;
}

function toSwarmMounts(config: ServiceConfig, options: SwarmSpecOptions): ServiceMount[] {
  const mounts: ServiceMount[] = [...(config.mounts ?? [])];
  const files = config.files ?? [];
  if (files.length === 0) return mounts;

  const filesDirectory = resolveFilesDirectory(options);
  const explicitMounts =
    options.fileMounts === undefined
      ? undefined
      : new Map(options.fileMounts.map((mount) => [mount.target, mount.source]));

  for (const file of files) {
    const source =
      explicitMounts?.get(file.target) ??
      (filesDirectory === undefined
        ? undefined
        : join(filesDirectory, serviceFileHostName(file.target)));
    if (source === undefined) {
      throw new Error(
        "toSwarm requires filesDirectory (or rootDir + serviceName) to derive file mounts",
      );
    }
    mounts.push({
      type: "bind",
      source,
      target: file.target,
      readOnly: true,
    });
  }

  return mounts;
}

function toMountSettings(mount: ServiceMount): MountSettings {
  return {
    Type: mount.type,
    Source: mount.source,
    Target: mount.target,
    ...(mount.readOnly === true ? { ReadOnly: true } : {}),
  };
}

function fromMountSettings(mount: MountSettings): ServiceMount {
  return {
    type: mount.Type === "volume" ? "volume" : "bind",
    source: mount.Source,
    target: mount.Target,
    ...(mount.ReadOnly === true ? { readOnly: true } : {}),
  };
}

function toNetworkAttachment(network: ServiceNetwork): NetworkAttachmentConfig {
  return {
    Target: network.name,
    ...(network.aliases !== undefined && network.aliases.length > 0
      ? { Aliases: [...network.aliases] }
      : {}),
  };
}

function fromNetworkAttachment(
  network: NetworkAttachmentConfig & { Target: string },
  networkNames: Readonly<Record<string, string>> | undefined,
): ServiceNetwork {
  const mapped =
    networkNames !== undefined && Object.hasOwn(networkNames, network.Target)
      ? networkNames[network.Target]
      : undefined;
  return {
    name: typeof mapped === "string" && mapped !== "" ? mapped : network.Target,
    ...(network.Aliases !== undefined && network.Aliases.length > 0
      ? { aliases: [...network.Aliases] }
      : {}),
  };
}

function toHealthConfig(healthcheck: HealthCheck): HealthConfig {
  return {
    Test: [...healthcheck.test],
    ...(healthcheck.intervalMs === undefined ? {} : { Interval: msToNs(healthcheck.intervalMs) }),
    ...(healthcheck.timeoutMs === undefined ? {} : { Timeout: msToNs(healthcheck.timeoutMs) }),
    ...(healthcheck.retries === undefined ? {} : { Retries: healthcheck.retries }),
    ...(healthcheck.startPeriodMs === undefined
      ? {}
      : { StartPeriod: msToNs(healthcheck.startPeriodMs) }),
  };
}

function fromHealthConfig(healthcheck: HealthConfig): HealthCheck | undefined {
  const mapped: HealthCheck = {
    test: healthcheck.Test === undefined ? [] : [...healthcheck.Test],
    ...(healthcheck.Interval === undefined ? {} : { intervalMs: nsToMs(healthcheck.Interval) }),
    ...(healthcheck.Timeout === undefined ? {} : { timeoutMs: nsToMs(healthcheck.Timeout) }),
    ...(healthcheck.Retries === undefined ? {} : { retries: healthcheck.Retries }),
    ...(healthcheck.StartPeriod === undefined
      ? {}
      : { startPeriodMs: nsToMs(healthcheck.StartPeriod) }),
  };
  const normalized = canonicalHealthCheck(mapped)!;
  const hasTest = healthcheck.Test !== undefined;
  const hasOptions =
    normalized.intervalMs !== undefined ||
    normalized.timeoutMs !== undefined ||
    normalized.retries !== undefined ||
    normalized.startPeriodMs !== undefined;
  if (!hasTest && !hasOptions) return undefined;
  return normalized;
}

function toRestartPolicy(restart: RestartPolicy): TaskRestartPolicy {
  return {
    Condition: restart.condition,
    ...(restart.delayMs === undefined ? {} : { Delay: msToNs(restart.delayMs) }),
    ...(restart.maxAttempts === undefined ? {} : { MaxAttempts: restart.maxAttempts }),
    ...(restart.windowMs === undefined ? {} : { Window: msToNs(restart.windowMs) }),
  };
}

function fromRestartPolicy(policy: TaskRestartPolicy): RestartPolicy {
  return {
    condition: (policy.Condition ?? "any") as RestartPolicy["condition"],
    ...(policy.Delay === undefined ? {} : { delayMs: nsToMs(policy.Delay) }),
    ...(policy.MaxAttempts === undefined ? {} : { maxAttempts: policy.MaxAttempts }),
    ...(policy.Window === undefined ? {} : { windowMs: nsToMs(policy.Window) }),
  };
}

function toSwarmUpdateConfig(config: UpdateConfig): SwarmUpdateConfig {
  return {
    Parallelism: config.parallelism ?? 1,
    Order: config.order ?? "stop-first",
    ...(config.delayMs === undefined ? {} : { Delay: msToNs(config.delayMs) }),
    ...(config.failureAction === undefined ? {} : { FailureAction: config.failureAction }),
    ...(config.monitorMs === undefined ? {} : { Monitor: msToNs(config.monitorMs) }),
    ...(config.maxFailureRatio === undefined ? {} : { MaxFailureRatio: config.maxFailureRatio }),
  };
}

function fromSwarmUpdateConfig(config: SwarmUpdateConfig): UpdateConfig | undefined {
  return canonicalUpdateConfig({
    ...(config.Parallelism === undefined ? {} : { parallelism: config.Parallelism }),
    ...(config.Delay === undefined ? {} : { delayMs: nsToMs(config.Delay) }),
    ...(config.Order === undefined ? {} : { order: config.Order as UpdateConfig["order"] }),
    ...(config.FailureAction === undefined
      ? {}
      : { failureAction: config.FailureAction as UpdateConfig["failureAction"] }),
    ...(config.Monitor === undefined ? {} : { monitorMs: nsToMs(config.Monitor) }),
    ...(config.MaxFailureRatio === undefined ? {} : { maxFailureRatio: config.MaxFailureRatio }),
  });
}

function resolveFilesDirectory(options: SwarmSpecOptions): string | undefined {
  if (options.filesDirectory !== undefined) return options.filesDirectory;
  if (options.rootDir !== undefined && options.serviceName !== undefined) {
    return serviceFilesDirectory(options.rootDir, options.serviceName);
  }
  return undefined;
}

function resolveManagedFilesDirectory(options: SwarmSpecOptions): string | undefined {
  if (options.managedFilesDirectory !== undefined) return options.managedFilesDirectory;
  return resolveFilesDirectory(options);
}

function isManagedFileMountSource(
  source: string | undefined,
  filesDirectory: string | undefined,
): boolean {
  if (typeof source !== "string" || source === "") return false;

  if (filesDirectory !== undefined) {
    const normalized = filesDirectory.replace(/[\\/]+$/, "");
    return (
      source === normalized ||
      source.startsWith(`${normalized}/`) ||
      source.startsWith(`${normalized}\\`)
    );
  }

  // When no rootDir/serviceName context is available (for example a raw
  // inspect spec in a unit test), recognize the controller's fixed layout.
  return /(^|[\\/])services[\\/][^\\/]+[\\/]files[\\/]/.test(source.replace(/\\/g, "/"));
}

function toPortConfig(port: ServicePort): PortConfig {
  const config: PortConfig = {
    Protocol: "tcp",
    TargetPort: port.target,
    PublishedPort: port.published,
  };
  return config;
}

function toMap(entries: (EnvVar | Label)[] | undefined, kind: string): Record<string, string> {
  const map: Record<string, string> = {};
  for (const entry of entries ?? []) {
    if (entry.name === "") {
      throw new Error(`${kind} name must not be empty`);
    }
    if (Object.hasOwn(map, entry.name)) {
      throw new Error(`duplicate ${kind} name "${entry.name}"`);
    }
    map[entry.name] = entry.value;
  }
  return map;
}

function fromMap(entries: string[] | undefined, kind: string): Record<string, string> {
  const map: Record<string, string> = {};
  for (const entry of entries ?? []) {
    const separator = entry.indexOf("=");
    if (separator === -1) {
      throw new Error(`invalid ${kind} entry ${JSON.stringify(entry)}; expected NAME=VALUE`);
    }
    map[entry.slice(0, separator)] = entry.slice(separator + 1);
  }
  return map;
}

function sortedEnv(map: Record<string, string>): EnvVar[] {
  return Object.entries(map)
    .map(([name, value]) => ({ name, value }))
    .sort(byName);
}

function byName(a: { name: string }, b: { name: string }): number {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}
