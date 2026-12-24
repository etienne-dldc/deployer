import { existsSync } from "node:fs";
import { dirname } from "node:path";
import type Docker from "dockerode";

export interface HelperHostConfigInput {
  rootDir: string;
  dockerSocket: string;
  dockerConfigPath: string;
}

/**
 * Build the minimal host configuration for an ephemeral update helper.
 *
 * Helpers only need the Docker socket, the shared data directory and the
 * read-only Docker config used for registry auth. They deliberately run with
 * no network namespace of their own (`NetworkMode: "none"`).
 */
export function buildHelperHostConfig(
  oldHostConfig: Docker.HostConfig,
  config: HelperHostConfigInput,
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
