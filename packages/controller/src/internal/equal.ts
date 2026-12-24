import { isDeepStrictEqual } from "node:util";
import type {
  EnvVar,
  Label,
  ServiceConfig,
  ServiceFile,
  ServiceMount,
  ServiceNetwork,
  ServicePort,
} from "@dldc/deployer-sdk";
import {
  canonicalHealthCheck,
  canonicalRestartPolicy,
  canonicalStopGracePeriodMs,
  canonicalUpdateConfig,
} from "../service/defaults.ts";
import { canonicalServiceLogging, DEFAULT_LOGGING } from "../service/logging.ts";

/**
 * Compare a desired `ServiceConfig` with `inspect().config`.
 *
 * `env`, `labels`, `ports`, `networks`, `mounts` and `files` encode maps and
 * sets, not sequences: Docker returns them in its own order (env comes back
 * sorted by name), so comparing them positionally would report a difference on
 * every run. They are compared as unordered entries, with network aliases also
 * treated as a set; `command` and `reload` stay ordered because they are
 * sequences. Policies and `stopGracePeriodMs` are compared deeply.
 *
 * Values that do not look like a `ServiceConfig` fall back to a deep compare,
 * so the helper is still usable for plain JSON.
 */
export function equal(a: unknown, b: unknown): boolean {
  if (!isServiceConfig(a) || !isServiceConfig(b)) {
    return isDeepStrictEqual(a, b);
  }

  return (
    a.image === b.image &&
    a.replicas === b.replicas &&
    isDeepStrictEqual(compact(a.command), compact(b.command)) &&
    isDeepStrictEqual(sortedPairs(a.env), sortedPairs(b.env)) &&
    isDeepStrictEqual(sortedPairs(a.labels), sortedPairs(b.labels)) &&
    isDeepStrictEqual(sortedPorts(a.ports), sortedPorts(b.ports)) &&
    isDeepStrictEqual(sortedNetworks(a.networks), sortedNetworks(b.networks)) &&
    isDeepStrictEqual(sortedMounts(a.mounts), sortedMounts(b.mounts)) &&
    isDeepStrictEqual(sortedFiles(a.files), sortedFiles(b.files)) &&
    isDeepStrictEqual(compact(a.reload), compact(b.reload)) &&
    isDeepStrictEqual(canonicalHealthCheck(a.healthcheck), canonicalHealthCheck(b.healthcheck)) &&
    isDeepStrictEqual(canonicalRestartPolicy(a.restart), canonicalRestartPolicy(b.restart)) &&
    isDeepStrictEqual(canonicalUpdateConfig(a.update), canonicalUpdateConfig(b.update)) &&
    isDeepStrictEqual(canonicalUpdateConfig(a.rollback), canonicalUpdateConfig(b.rollback)) &&
    canonicalStopGracePeriodMs(a.stopGracePeriodMs) ===
      canonicalStopGracePeriodMs(b.stopGracePeriodMs) &&
    isDeepStrictEqual(canonicalLogging(a.logging), canonicalLogging(b.logging))
  );
}

function canonicalLogging(logging: ServiceConfig["logging"]): ServiceConfig["logging"] {
  try {
    return canonicalServiceLogging(logging, DEFAULT_LOGGING);
  } catch {
    return logging;
  }
}

function isServiceConfig(value: unknown): value is ServiceConfig {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return typeof record.image === "string" && typeof record.replicas === "number";
}

function compact<T>(values: T[] | undefined): T[] | undefined {
  return values === undefined || values.length === 0 ? undefined : values;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sortedPairs(entries: (EnvVar | Label)[] | undefined): (EnvVar | Label)[] | undefined {
  if (entries === undefined || entries.length === 0) return undefined;
  return [...entries].sort((a, b) => compareText(a.name, b.name));
}

function sortedPorts(ports: ServicePort[] | undefined): ServicePort[] | undefined {
  if (ports === undefined || ports.length === 0) return undefined;
  return [...ports].sort((a, b) => a.target - b.target || a.published - b.published);
}

function sortedNetworks(
  networks: ServiceNetwork[] | undefined,
): { name: string; aliases: string[] | undefined }[] | undefined {
  if (networks === undefined || networks.length === 0) return undefined;
  return networks
    .map((network) => ({
      name: network.name,
      aliases:
        network.aliases === undefined || network.aliases.length === 0
          ? undefined
          : [...network.aliases].sort(compareText),
    }))
    .sort((a, b) => compareText(a.name, b.name));
}

function sortedMounts(
  mounts: ServiceMount[] | undefined,
):
  | { type: ServiceMount["type"]; source: string; target: string; readOnly: true | undefined }[]
  | undefined {
  if (mounts === undefined || mounts.length === 0) return undefined;
  return mounts
    .map((mount) => ({
      type: mount.type,
      source: mount.source,
      target: mount.target,
      readOnly: mount.readOnly === true ? (true as const) : undefined,
    }))
    .sort(
      (a, b) =>
        compareText(a.target, b.target) ||
        compareText(a.source, b.source) ||
        compareText(a.type, b.type),
    );
}

function sortedFiles(
  files: ServiceFile[] | undefined,
): { target: string; content: string; mode: number | undefined }[] | undefined {
  if (files === undefined || files.length === 0) return undefined;
  return files
    .map((file) => ({ target: file.target, content: file.content, mode: file.mode }))
    .sort(
      (a, b) =>
        compareText(a.target, b.target) ||
        compareText(a.content, b.content) ||
        (a.mode ?? -1) - (b.mode ?? -1),
    );
}
