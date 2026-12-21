import type Docker from "dockerode";
import { posix } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ServiceConfig, ServiceFile, ServiceState, ServiceVersion } from "@dldc/deployer-sdk";
import { equal } from "../internal/equal.ts";
import { ServiceFileStore } from "../service/files.ts";
import { fromSwarm, toSwarm } from "../service/spec.ts";
import type { DockerAuthStore } from "./auth.ts";
import { execInService } from "./reload.ts";

export const DEFAULT_CONVERGE_TIMEOUT_MS = 60_000;
export const DEFAULT_CONVERGE_INTERVAL_MS = 500;

/** Thrown when `update` is applied with a `version` that is no longer current. */
export class ServiceVersionConflictError extends Error {
  constructor(name: string, version: number) {
    super(`service "${name}" changed since version ${String(version)}; inspect it again`);
    this.name = "ServiceVersionConflictError";
  }
}

export interface ServiceManager {
  inspect(name: string): Promise<ServiceState | null>;
  list(): Promise<ServiceState[]>;
  create(name: string, config: ServiceConfig): Promise<ServiceVersion>;
  update(name: string, config: ServiceConfig, version: number): Promise<ServiceVersion>;
  remove(name: string): Promise<null>;
  serviceConverged(name: string, timeoutMs?: number): Promise<null>;
}

export interface ServiceManagerOptions {
  /**
   * Image used for one-shot helper containers. It must already be present on
   * the host; the controller uses it to create missing bind mount directories.
   */
  runnerImage: string;
  /**
   * Registry credentials forwarded to Docker as `X-Registry-Auth` on Swarm
   * service create/update. Without this, Swarm tasks cannot pull private
   * images even when the host has a Docker config.
   */
  dockerAuth?: DockerAuthStore;
}

/**
 * Low-level Swarm service operations behind the internal API.
 *
 * This is deliberately not a reconciler: it applies exactly what the deploy
 * repository asks for and reports live state. The repository decides when to
 * create, update or remove.
 */
export function createServiceManager(
  docker: Docker,
  rootDir: string,
  options: ServiceManagerOptions,
): ServiceManager {
  const files = new ServiceFileStore(rootDir);
  const ensuredBindSources = new Set<string>();
  const networkNameById = new Map<string, string>();
  const knownNetworkNames = new Set<string>();
  const checkedNetworkTargets = new Set<string>();
  let networksLoaded = false;

  /**
   * Swarm inspect reports attached network IDs in `TaskTemplate.Networks`.
   * Resolve them to names through one cached `listNetworks()` call so live
   * configs compare cleanly with desired configs that declare names.
   */
  async function resolveNetworkNames(
    specs: readonly Docker.ServiceSpec[],
  ): Promise<Record<string, string>> {
    const targets = new Set<string>();
    for (const spec of specs) {
      for (const network of spec.TaskTemplate?.Networks ?? []) {
        if (typeof network.Target === "string" && network.Target !== "") {
          targets.add(network.Target);
        }
      }
    }
    if (targets.size === 0) return {};

    const needsRefresh =
      !networksLoaded || [...targets].some((target) => !checkedNetworkTargets.has(target));
    if (needsRefresh) {
      const networks = await docker.listNetworks();
      networksLoaded = true;
      networkNameById.clear();
      knownNetworkNames.clear();
      for (const network of networks) {
        if (
          typeof network.Id !== "string" ||
          network.Id === "" ||
          typeof network.Name !== "string" ||
          network.Name === ""
        ) {
          continue;
        }
        networkNameById.set(network.Id, network.Name);
        knownNetworkNames.add(network.Name);
      }
      for (const target of targets) checkedNetworkTargets.add(target);
    }

    const resolved: Record<string, string> = {};
    for (const target of targets) {
      // A target that is already a valid network name stays as-is; otherwise
      // map a known network ID to its name. Unknown IDs are left untouched.
      if (knownNetworkNames.has(target)) continue;
      const name = networkNameById.get(target);
      if (name !== undefined) resolved[target] = name;
    }
    return resolved;
  }

  async function ensureBindMountSources(config: ServiceConfig): Promise<void> {
    const sources = bindMountSources(config);
    const pending = sources.filter((source) => !ensuredBindSources.has(source));
    if (pending.length === 0) return;

    try {
      const helper = await docker.createContainer({
        Image: options.runnerImage,
        Cmd: [
          "sh",
          "-c",
          'mkdir -p -m 0777 "$@" && chmod 0777 "$@"',
          "sh",
          ...pending.map((source) => `/host${source}`),
        ],
        User: "0:0",
        HostConfig: {
          NetworkMode: "none",
          Binds: ["/:/host:rw"],
        },
      });
      try {
        await helper.start();
        const result = await helper.wait();
        if (result.StatusCode !== 0) {
          throw new Error(`mkdir helper exited with status ${String(result.StatusCode)}`);
        }
      } finally {
        await helper.remove({ force: true }).catch(() => undefined);
      }
    } catch (error) {
      throw new Error(
        `failed to create bind mount source directories on the host (${pending.join(", ")}): ${errorText(error)}`,
      );
    }

    for (const source of pending) {
      ensuredBindSources.add(source);
    }
  }

  async function inspectLive(name: string): Promise<Docker.Service | null> {
    try {
      return await docker.getService(name).inspect();
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  }

  async function configFromLive(
    name: string,
    spec: Docker.ServiceSpec,
    networkNames?: Readonly<Record<string, string>>,
  ): Promise<ServiceConfig> {
    const resolvedNetworks = networkNames ?? (await resolveNetworkNames([spec]));
    if (name === "") {
      return fromSwarm(spec, { networkNames: resolvedNetworks });
    }
    const filesDirectory = files.filesDirectory(name);
    const baseConfig = fromSwarm(spec, {
      managedFilesDirectory: filesDirectory,
      networkNames: resolvedNetworks,
    });
    return files.mergeConfig(name, baseConfig);
  }

  async function stateOf(name: string): Promise<ServiceState> {
    const live = await inspectLive(name);
    if (!live) {
      throw new Error(`service "${name}" does not exist`);
    }
    if (!live.Spec) {
      throw new Error(`service "${name}" has no spec`);
    }
    return {
      name,
      config: await configFromLive(name, live.Spec),
      version: live.Version?.Index ?? 0,
    };
  }

  return {
    async inspect(name) {
      const live = await inspectLive(name);
      if (!live || !live.Spec) return null;
      return {
        name,
        config: await configFromLive(name, live.Spec),
        version: live.Version?.Index ?? 0,
      };
    },

    async list() {
      const services = await docker.listServices();
      const specs = services
        .map((service) => service.Spec)
        .filter((spec): spec is Docker.ServiceSpec => spec !== undefined);
      const networkNames = await resolveNetworkNames(specs);
      const states: ServiceState[] = [];
      for (const service of services) {
        if (service.Spec === undefined) continue;
        const name = service.Spec.Name ?? "";
        states.push({
          name,
          config: await configFromLive(name, service.Spec as Docker.ServiceSpec, networkNames),
          version: service.Version?.Index ?? 0,
        });
      }
      return states;
    },

    async create(name, config) {
      const spec = toSwarm(config, { filesDirectory: files.filesDirectory(name) });
      const auth = options.dockerAuth?.authForImage(config.image);
      await ensureBindMountSources(config);
      await files.write(name, config.files, config.reload);
      if (auth === undefined) {
        await docker.createService({ Name: name, ...spec });
      } else {
        await docker.createService(auth, { Name: name, ...spec });
      }
      return { version: (await stateOf(name)).version };
    },

    async update(name, config, version) {
      const live = await inspectLive(name);
      if (!live) {
        throw new Error(`service "${name}" does not exist`);
      }
      if (!live.Spec) {
        throw new Error(`service "${name}" has no spec`);
      }

      const liveVersion = live.Version?.Index ?? 0;
      const liveConfig = await configFromLive(name, live.Spec);
      const filesDirectory = files.filesDirectory(name);
      const filesChanged = !equal(liveConfig.files, config.files);
      const reloadChanged = !equal(liveConfig.reload, config.reload);
      const otherFieldsEqual = equal(
        { ...liveConfig, files: undefined, reload: undefined },
        { ...config, files: undefined, reload: undefined },
      );
      const sameTargets = sameFileTargets(liveConfig.files, config.files);
      const reload = config.reload;
      const hasReload = reload !== undefined && reload.length > 0;
      const taskTemplateChanged = !equal(
        taskTemplateConfig(liveConfig),
        taskTemplateConfig(config),
      );

      if (!filesChanged && !reloadChanged && otherFieldsEqual) {
        if (liveVersion !== version) {
          throw new ServiceVersionConflictError(name, version);
        }
        return { version: liveVersion };
      }

      if (otherFieldsEqual && sameTargets && filesChanged) {
        if (liveVersion !== version) {
          throw new ServiceVersionConflictError(name, version);
        }
        await files.write(name, config.files, config.reload);
        if (hasReload) {
          await execInService(docker, name, reload);
          return { version: liveVersion };
        }
        // Without a reload command, fall through to a forced service update
        // below so Swarm replaces the tasks and they read the rewritten files.
      } else if (!filesChanged && reloadChanged && otherFieldsEqual) {
        if (liveVersion !== version) {
          throw new ServiceVersionConflictError(name, version);
        }
        await files.write(name, config.files, config.reload);
        return { version: liveVersion };
      } else {
        await ensureBindMountSources(config);
        await files.write(name, config.files, config.reload);
      }

      const spec = toSwarm(config, { filesDirectory });
      const auth = options.dockerAuth?.authForImage(config.image);
      const forceUpdate = filesChanged && !hasReload && !taskTemplateChanged;
      try {
        // The update body is the full spec: Docker rejects a body without the
        // service name ("renaming services is not supported"). Changed files
        // do not alter the Swarm spec (mount paths are stable), so increment
        // TaskTemplate.ForceUpdate when a roll is needed to read them.
        const body = buildUpdateBody(name, spec, version, live.Spec, forceUpdate);
        const service = docker.getService(name);
        if (auth === undefined) {
          await service.update(body);
        } else {
          // dockerode accepts auth as a separate first argument, although its
          // type declarations only describe the single-options form.
          const authAware = service as Docker.Service & {
            update(auth: Docker.AuthConfig, options: unknown): Promise<unknown>;
          };
          await authAware.update(auth, body);
        }
      } catch (error) {
        if (isVersionConflict(error)) {
          throw new ServiceVersionConflictError(name, version);
        }
        if (isNotFound(error)) {
          throw new Error(`service "${name}" does not exist`);
        }
        throw error;
      }
      const nextVersion = (await stateOf(name)).version;
      if (filesChanged && hasReload && !taskTemplateChanged) {
        await execInService(docker, name, reload);
      }
      return { version: nextVersion };
    },

    async remove(name) {
      try {
        await docker.getService(name).remove();
      } catch (error) {
        if (!isNotFound(error)) throw error;
      }
      await files.remove(name);
      return null;
    },

    async serviceConverged(name, timeoutMs = DEFAULT_CONVERGE_TIMEOUT_MS) {
      const deadline = Date.now() + timeoutMs;
      let last = "no tasks reported";

      for (;;) {
        const progress = await convergence(name);
        last = `running ${String(progress.running)}/${String(progress.desired)}`;

        if (progress.desired === 0 || progress.running === progress.desired) {
          return null;
        }
        if (Date.now() >= deadline) {
          throw new Error(
            `service "${name}" did not converge within ${String(timeoutMs)}ms (${last})`,
          );
        }

        await delay(DEFAULT_CONVERGE_INTERVAL_MS);
      }
    },
  };

  async function convergence(name: string): Promise<{ desired: number; running: number }> {
    const live = await inspectLive(name);
    if (!live) {
      throw new Error(`service "${name}" does not exist`);
    }

    const desired = live.Spec?.Mode?.Replicated?.Replicas ?? 1;

    const tasks = (await docker.listTasks({
      filters: { service: [name], "desired-state": ["running"] },
    })) as { Status?: { State?: string } }[];

    return {
      desired,
      running: tasks.filter((task) => task.Status?.State === "running").length,
    };
  }
}

function bindMountSources(config: ServiceConfig): string[] {
  const sources = new Set<string>();
  for (const mount of config.mounts ?? []) {
    if (mount.type !== "bind") continue;

    const source = mount.source;
    if (!posix.isAbsolute(source)) {
      throw new Error(`invalid bind mount source ${JSON.stringify(source)}: path must be absolute`);
    }
    if (source.includes("\0")) {
      throw new Error(
        `invalid bind mount source ${JSON.stringify(source)}: path must not contain NUL`,
      );
    }
    const normalized = posix.normalize(source);
    if (normalized !== source) {
      throw new Error(
        `invalid bind mount source ${JSON.stringify(source)}: path must be normalized (use ${JSON.stringify(normalized)})`,
      );
    }
    sources.add(source);
  }
  return [...sources];
}

function sameFileTargets(
  before: ServiceFile[] | undefined,
  after: ServiceFile[] | undefined,
): boolean {
  const left = (before ?? []).map((file) => file.target).sort(compareText);
  const right = (after ?? []).map((file) => file.target).sort(compareText);
  return left.length === right.length && left.every((target, index) => target === right[index]);
}

function taskTemplateConfig(config: ServiceConfig): ServiceConfig {
  return {
    image: config.image,
    replicas: 0,
    command: config.command,
    env: config.env,
    mounts: config.mounts,
    networks: config.networks,
    // Mounts depend on file targets, not their content or mode.
    files: config.files?.map((file) => ({ target: file.target, content: "" })),
    healthcheck: config.healthcheck,
    restart: config.restart,
    stopGracePeriodMs: config.stopGracePeriodMs,
  };
}

function buildUpdateBody(
  name: string,
  spec: Docker.ServiceSpec,
  version: number,
  liveSpec: Docker.ServiceSpec,
  forceUpdate: boolean,
): Docker.ServiceSpec & { Name: string; version: number } {
  if (!forceUpdate) {
    return { Name: name, ...spec, version };
  }
  const current = liveSpec.TaskTemplate?.ForceUpdate;
  const next = (typeof current === "number" && Number.isFinite(current) ? current : 0) + 1;
  return {
    Name: name,
    ...spec,
    TaskTemplate: { ...spec.TaskTemplate, ForceUpdate: next },
    version,
  };
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

interface DockerError {
  statusCode?: number;
  message?: string;
  reason?: string;
  json?: { message?: string };
}

function asDockerError(error: unknown): DockerError | null {
  return typeof error === "object" && error !== null ? (error as DockerError) : null;
}

function errorText(error: unknown): string {
  const dockerError = asDockerError(error);
  return dockerError?.json?.message ?? dockerError?.reason ?? dockerError?.message ?? String(error);
}

export function isNotFound(error: unknown): boolean {
  return asDockerError(error)?.statusCode === 404;
}

export function isVersionConflict(error: unknown): boolean {
  return /out of sequence|update out of sequence/i.test(errorText(error));
}
