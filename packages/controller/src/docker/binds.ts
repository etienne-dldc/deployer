import type Docker from "dockerode";
import { posix } from "node:path";
import type { ServiceMount } from "@dldc/deployer-sdk";
import { containerLogConfig, type LoggingDefaults } from "../service/logging.ts";

/**
 * Validate bind mount sources and return the unique absolute source paths.
 *
 * Host paths must be absolute, normalized and free of NUL so they map cleanly
 * to the host filesystem and to the `/host` bind used by the mkdir helper.
 */
export function bindMountSources(mounts: readonly ServiceMount[] | undefined): string[] {
  const sources = new Set<string>();
  for (const mount of mounts ?? []) {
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

/** Validate the basic shape of a mount list before any Docker call. */
export function validateMounts(mounts: readonly ServiceMount[] | undefined): void {
  for (const mount of mounts ?? []) {
    if (mount.type !== "bind" && mount.type !== "volume") {
      throw new Error(
        `invalid mount type ${JSON.stringify(mount.type)}: expected "bind" or "volume"`,
      );
    }
    if (typeof mount.source !== "string" || mount.source === "") {
      throw new Error("mount source must be a non-empty string");
    }
    if (typeof mount.target !== "string" || !posix.isAbsolute(mount.target)) {
      throw new Error(
        `invalid mount target ${JSON.stringify(mount.target)}: path must be absolute`,
      );
    }
    if (mount.target.includes("\0")) {
      throw new Error(
        `invalid mount target ${JSON.stringify(mount.target)}: path must not contain NUL`,
      );
    }
    const normalizedTarget = posix.normalize(mount.target);
    if (normalizedTarget !== mount.target) {
      throw new Error(
        `invalid mount target ${JSON.stringify(mount.target)}: path must be normalized (use ${JSON.stringify(normalizedTarget)})`,
      );
    }
    if (mount.readOnly !== undefined && typeof mount.readOnly !== "boolean") {
      throw new Error("mount readOnly must be a boolean");
    }
  }
  bindMountSources(mounts);
}

/**
 * Create missing bind mount source directories on the host with a one-shot
 * helper container from the configured runner image. The helper mounts the
 * host root at `/host` and chmods directories to 0777 so arbitrary non-root
 * service/job UIDs can write them (world-writable by design).
 */
export async function ensureBindMountSources(
  docker: Docker,
  runnerImage: string,
  sources: readonly string[],
  ensured: Set<string>,
  logging?: LoggingDefaults,
): Promise<void> {
  const pending = sources.filter((source) => !ensured.has(source));
  if (pending.length === 0) return;

  try {
    const helper = await docker.createContainer({
      Image: runnerImage,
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
        ...(logging === undefined ? {} : { LogConfig: containerLogConfig(logging) }),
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
    ensured.add(source);
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
