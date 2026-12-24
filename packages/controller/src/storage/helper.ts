import type Docker from "dockerode";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type {
  StoragePathUsage,
  StoragePruneEntry,
  StorageVolumeEntry,
  StorageVolumeEntryType,
} from "@dldc/deployer-sdk";
import { validateVolumeName } from "./host-paths.ts";
import { MultiplexedDecoder } from "../docker/output.ts";
import {
  containerLogConfig,
  resolveLoggingDefaults,
  type LoggingDefaults,
} from "../service/logging.ts";

export const STORAGE_HELPER_RESULT_MARKER = "DEPLOYER_STORAGE_RESULT:";
export const DEFAULT_STORAGE_HELPER_TIMEOUT_MS = 60_000;
export const MAX_STORAGE_HELPER_OUTPUT_BYTES = 4 * 1024 * 1024;
export const STORAGE_HELPER_CONTAINER_PREFIX = "deployer-storage-";
export const VOLUME_INSPECT_MOUNT_PATH = "/volume";
export const MAX_VOLUME_INSPECT_ENTRIES = 100;
export const MAX_VOLUME_INSPECT_SCAN_ENTRIES = 10_000;
export const MAX_VOLUME_INSPECT_DEPTH = 32;

export interface StorageHelperPruneRequest {
  path: string;
  maxAgeDays?: number;
  keepNewest?: number;
  dryRun: boolean;
  nowMs: number;
}

export interface StorageHelperPruneResult {
  removedCount: number;
  keptCount: number;
  reclaimedBytes: number;
  removed: StoragePruneEntry[];
  truncated: boolean;
}

export interface StorageHelperVolumeInspectResult {
  totalBytes: number;
  entries: StorageVolumeEntry[];
  truncated: boolean;
}

/** Injectable host-path helper used by tests without Docker. */
export interface StorageHelperExecutor {
  usage(paths: readonly string[]): Promise<StoragePathUsage[]>;
  prune(options: StorageHelperPruneRequest): Promise<StorageHelperPruneResult>;
  inspectVolume(name: string): Promise<StorageHelperVolumeInspectResult>;
}

export interface StorageHelperOptions {
  runnerImage: string;
  loggingDefaults?: LoggingDefaults;
  timeoutMs?: number;
}

/**
 * Inline Node script run inside the one-shot helper container.
 *
 * It receives `<hostPrefix> <mode> <payloadJson>` as arguments, where the host
 * root is bind-mounted at `/host`. It never follows symlink directories and
 * writes exactly one marker-prefixed JSON line on success. Expressed with
 * `String.raw` so regex escapes survive unchanged.
 */
export const STORAGE_HELPER_SCRIPT = String.raw`
"use strict";
const fs = require("node:fs/promises");
const path = require("node:path");
const MARKER = "DEPLOYER_STORAGE_RESULT:";
const hostPrefix = process.argv[1] || "/host";
const mode = process.argv[2];
const payload = JSON.parse(process.argv[3] || "{}");
const prefix = hostPrefix === "/" ? "" : hostPrefix.replace(/\/+$/, "");

function toHostPath(p) {
  if (typeof p !== "string" || p[0] !== "/") {
    throw new Error("invalid helper path");
  }
  if (p.includes("\0")) throw new Error("invalid helper path");
  const normalized = path.posix.normalize(p);
  const target = normalized === "/" ? prefix || "/" : prefix + normalized;
  if (prefix !== "" && target !== prefix && !target.startsWith(prefix + "/")) {
    throw new Error("helper path escapes the host mount");
  }
  return { target: target, normalized: normalized };
}

function isMissing(error) {
  return Boolean(error) && (error.code === "ENOENT" || error.code === "ENOTDIR");
}

async function measurePath(target) {
  let stat;
  try {
    stat = await fs.lstat(target);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
  let bytes = 0;
  let files = 0;
  let directories = 0;
  async function walk(current, currentStat) {
    if (currentStat.isDirectory()) {
      directories += 1;
      const entries = await fs.readdir(current);
      entries.sort();
      for (const name of entries) {
        const child = path.join(current, name);
        const childStat = await fs.lstat(child);
        await walk(child, childStat);
      }
    } else {
      files += 1;
      if (Number.isFinite(currentStat.size) && currentStat.size > 0) {
        bytes += currentStat.size;
      }
    }
  }
  await walk(target, stat);
  return {
    bytes: bytes,
    files: files,
    directories: directories,
    modifiedAt: stat.mtime.toISOString(),
  };
}

async function treeBytes(current, currentStat) {
  if (!currentStat.isDirectory()) {
    return Number.isFinite(currentStat.size) && currentStat.size > 0 ? currentStat.size : 0;
  }
  let total = 0;
  const entries = await fs.readdir(current);
  for (const name of entries) {
    const child = path.join(current, name);
    const childStat = await fs.lstat(child);
    total += await treeBytes(child, childStat);
  }
  return total;
}

async function runUsage() {
  const paths = Array.isArray(payload.paths) ? payload.paths : [];
  const result = [];
  for (const p of paths) {
    const resolved = toHostPath(p);
    const measured = await measurePath(resolved.target);
    if (measured === null) {
      result.push({
        path: p,
        exists: false,
        bytes: 0,
        files: 0,
        directories: 0,
        modifiedAt: null,
      });
    } else {
      result.push({
        path: p,
        exists: true,
        bytes: measured.bytes,
        files: measured.files,
        directories: measured.directories,
        modifiedAt: measured.modifiedAt,
      });
    }
  }
  return { mode: "usage", paths: result };
}

async function runPrune() {
  const resolved = toHostPath(payload.path);
  if (prefix !== "" && resolved.target === prefix) {
    throw new Error("refusing to prune the host mount root");
  }
  if (resolved.normalized === "/") {
    throw new Error("refusing to prune the filesystem root");
  }
  let targetStat;
  try {
    targetStat = await fs.lstat(resolved.target);
  } catch (error) {
    if (isMissing(error)) {
      return {
        mode: "prune",
        removedCount: 0,
        keptCount: 0,
        reclaimedBytes: 0,
        removed: [],
        truncated: false,
      };
    }
    throw error;
  }
  if (!targetStat.isDirectory()) {
    throw new Error("prune path is not a directory");
  }

  const names = await fs.readdir(resolved.target);
  names.sort();
  const entries = [];
  for (const name of names) {
    const childTarget = path.join(resolved.target, name);
    const stat = await fs.lstat(childTarget);
    const bytes = await treeBytes(childTarget, stat);
    const mtimeMs = stat.mtimeMs;
    entries.push({
      name: name,
      hostPath: childTarget,
      path: path.posix.join(resolved.normalized, name),
      bytes: bytes,
      mtimeMs: mtimeMs,
      modifiedAt: new Date(mtimeMs).toISOString(),
    });
  }
  entries.sort(function sortNewestFirst(a, b) {
    if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });

  const keepNewest = Number.isInteger(payload.keepNewest) ? payload.keepNewest : 0;
  const hasAge = payload.maxAgeDays !== undefined && payload.maxAgeDays !== null;
  const cutoffMs = hasAge
    ? payload.nowMs - payload.maxAgeDays * 24 * 60 * 60 * 1000
    : null;
  const candidates = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (index < keepNewest) continue;
    if (cutoffMs !== null && !(entry.mtimeMs < cutoffMs)) continue;
    candidates.push(entry);
  }

  const dryRun = payload.dryRun === true;
  if (!dryRun) {
    for (const candidate of candidates) {
      await fs.rm(candidate.hostPath, { recursive: true, force: true });
    }
  }

  const removed = candidates.map(function toResult(entry) {
    return {
      name: entry.name,
      path: entry.path,
      bytes: entry.bytes,
      modifiedAt: entry.modifiedAt,
    };
  });
  const truncated = removed.length > 100;
  return {
    mode: "prune",
    removedCount: candidates.length,
    keptCount: entries.length - candidates.length,
    reclaimedBytes: candidates.reduce(function sum(total, entry) {
      return total + entry.bytes;
    }, 0),
    removed: removed.slice(0, 100),
    truncated: truncated,
  };
}

function clampInt(value, fallback, maximum) {
  if (!Number.isInteger(value) || value < 1) return fallback;
  return Math.min(value, maximum);
}

function volumeEntryType(stat) {
  if (stat.isSymbolicLink()) return "symlink";
  if (stat.isDirectory()) return "directory";
  if (stat.isFile()) return "file";
  return "other";
}

async function runVolumeInspect() {
  const resolved = toHostPath("/");
  let rootStat;
  try {
    rootStat = await fs.lstat(resolved.target);
  } catch (error) {
    if (isMissing(error)) {
      return { mode: "volume-inspect", totalBytes: 0, entries: [], truncated: false };
    }
    throw error;
  }
  if (!rootStat.isDirectory()) {
    throw new Error("volume root is not a directory");
  }
  const maxEntries = clampInt(payload.maxEntries, 100, 200);
  const maxScanEntries = clampInt(payload.maxScanEntries, 10000, 50000);
  const maxDepth = clampInt(payload.maxDepth, 32, 128);
  let scanned = 0;
  let truncated = false;

  function consumeScan() {
    if (scanned >= maxScanEntries) {
      truncated = true;
      return false;
    }
    scanned += 1;
    return true;
  }

  async function measureDirectory(target, depth) {
    if (depth > maxDepth) {
      truncated = true;
      return 0;
    }
    let names;
    try {
      names = await fs.readdir(target);
    } catch (error) {
      if (isMissing(error)) return 0;
      truncated = true;
      return 0;
    }
    names.sort();
    let total = 0;
    for (const name of names) {
      if (!consumeScan()) break;
      const child = path.join(target, name);
      let stat;
      try {
        stat = await fs.lstat(child);
      } catch (error) {
        if (isMissing(error)) continue;
        truncated = true;
        continue;
      }
      if (stat.isDirectory()) {
        total += await measureDirectory(child, depth + 1);
      } else if (Number.isFinite(stat.size) && stat.size > 0) {
        total += stat.size;
      }
    }
    return total;
  }

  const rootEntries = await fs.readdir(resolved.target);
  rootEntries.sort();
  if (rootEntries.length > maxEntries) truncated = true;
  const entries = [];
  for (const name of rootEntries.slice(0, maxEntries)) {
    const child = path.join(resolved.target, name);
    let stat;
    try {
      stat = await fs.lstat(child);
    } catch (error) {
      if (isMissing(error)) continue;
      truncated = true;
      continue;
    }
    let bytes = 0;
    if (stat.isDirectory()) {
      bytes = await measureDirectory(child, 1);
    } else if (Number.isFinite(stat.size) && stat.size > 0) {
      bytes = stat.size;
    }
    entries.push({
      name: name,
      type: volumeEntryType(stat),
      bytes: bytes,
      modifiedAt: stat.mtime instanceof Date ? stat.mtime.toISOString() : null,
    });
  }
  const totalBytes = entries.reduce(function sum(total, entry) {
    return total + entry.bytes;
  }, 0);
  return { mode: "volume-inspect", totalBytes, entries, truncated };
}

async function main() {
  let result;
  if (mode === "usage") result = await runUsage();
  else if (mode === "prune") result = await runPrune();
  else if (mode === "volume-inspect") result = await runVolumeInspect();
  else throw new Error("unknown storage helper mode: " + String(mode));
  process.stdout.write(MARKER + JSON.stringify(result) + "\n");
}

main().catch(function onError(error) {
  const text = error && error.stack ? error.stack : String(error);
  process.stderr.write("storage helper error: " + text + "\n");
  process.exitCode = 1;
});
`;

/** Build the one-shot helper that runs the inline script in Docker. */
export function createDockerStorageHelper(
  docker: Docker,
  options: StorageHelperOptions,
): StorageHelperExecutor {
  const loggingDefaults = resolveLoggingDefaults(options.loggingDefaults);
  const timeoutMs = options.timeoutMs ?? DEFAULT_STORAGE_HELPER_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) {
    throw new Error("storage helper timeoutMs must be a positive integer");
  }

  async function run(
    mode: "usage" | "prune" | "volume-inspect",
    payload: Record<string, unknown>,
    mount: { hostPrefix: string; bind: string },
  ): Promise<unknown> {
    const payloadJson = JSON.stringify(payload);
    const container = await docker.createContainer({
      name: `${STORAGE_HELPER_CONTAINER_PREFIX}${randomUUID().slice(0, 8)}`,
      Image: options.runnerImage,
      Cmd: ["node", "-e", STORAGE_HELPER_SCRIPT, mount.hostPrefix, mode, payloadJson],
      User: "0:0",
      Tty: false,
      HostConfig: {
        NetworkMode: "none",
        Binds: [mount.bind],
        LogConfig: containerLogConfig(loggingDefaults),
      },
    });

    let stream: NodeJS.ReadableStream | undefined;
    let streamClosed: Promise<void> | undefined;
    const capture = new BoundedOutput(MAX_STORAGE_HELPER_OUTPUT_BYTES);

    try {
      stream = await container.attach({ stream: true, stdout: true, stderr: true });
      const decoder = new MultiplexedDecoder((text) => capture.push(text));
      stream.on("data", (chunk: Buffer) => decoder.push(chunk));
      stream.on("error", () => {
        // The exit code below reports a container that dies mid-stream.
      });
      streamClosed = new Promise<void>((resolve) => {
        const done = () => resolve();
        stream?.once("end", done);
        stream?.once("close", done);
        stream?.once("error", done);
      });

      await container.start();
      const finished = await waitWithTimeout(container, timeoutMs);
      if (finished.timedOut) {
        await container.kill().catch(() => undefined);
        await settleStream(streamClosed);
        throw new Error(`storage helper timed out after ${String(timeoutMs)}ms`);
      }
      await settleStream(streamClosed);

      const output = capture.text();
      if (capture.overflowed) {
        throw new Error(
          `storage helper output exceeded ${String(MAX_STORAGE_HELPER_OUTPUT_BYTES)} bytes`,
        );
      }
      if (finished.exitCode !== 0) {
        const detail = cleanOutput(output);
        throw new Error(
          `storage helper exited with code ${String(finished.exitCode ?? "unknown")}${detail === "" ? "" : `: ${detail}`}`,
        );
      }
      const line = findResultLine(output);
      if (line === undefined) {
        const detail = cleanOutput(output);
        throw new Error(
          `storage helper did not return a result${detail === "" ? "" : `: ${detail}`}`,
        );
      }
      try {
        return JSON.parse(line) as unknown;
      } catch (error) {
        throw new Error(
          `storage helper returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    } finally {
      if (stream && "destroy" in stream) {
        (stream as { destroy: () => void }).destroy();
      }
      await container.remove({ force: true }).catch(() => undefined);
    }
  }

  return {
    async usage(paths) {
      const raw = await run(
        "usage",
        { paths: [...paths] },
        { hostPrefix: "/host", bind: "/:/host:ro" },
      );
      return parseUsageHelperResult(raw, paths);
    },
    async prune(request) {
      const payload: Record<string, unknown> = {
        path: request.path,
        dryRun: request.dryRun,
        nowMs: request.nowMs,
      };
      if (request.maxAgeDays !== undefined) payload.maxAgeDays = request.maxAgeDays;
      if (request.keepNewest !== undefined) payload.keepNewest = request.keepNewest;
      const raw = await run("prune", payload, { hostPrefix: "/host", bind: "/:/host:rw" });
      return parsePruneHelperResult(raw);
    },
    async inspectVolume(name) {
      const validated = validateVolumeName(name);
      const raw = await run(
        "volume-inspect",
        {
          maxEntries: MAX_VOLUME_INSPECT_ENTRIES,
          maxScanEntries: MAX_VOLUME_INSPECT_SCAN_ENTRIES,
          maxDepth: MAX_VOLUME_INSPECT_DEPTH,
        },
        {
          hostPrefix: VOLUME_INSPECT_MOUNT_PATH,
          bind: `${validated}:${VOLUME_INSPECT_MOUNT_PATH}:ro`,
        },
      );
      return parseVolumeInspectHelperResult(raw);
    },
  };
}

function parseUsageHelperResult(
  raw: unknown,
  requestedPaths: readonly string[],
): StoragePathUsage[] {
  if (!isRecord(raw) || raw.mode !== "usage" || !Array.isArray(raw.paths)) {
    throw new Error("storage helper returned an invalid usage result");
  }
  if (raw.paths.length !== requestedPaths.length) {
    throw new Error(
      `storage helper returned ${String(raw.paths.length)} path results for ${String(requestedPaths.length)} requested paths`,
    );
  }
  return raw.paths.map((entry, index) => {
    if (!isRecord(entry)) {
      throw new Error("storage helper returned an invalid usage entry");
    }
    const path = entry.path;
    const exists = entry.exists;
    const bytes = entry.bytes;
    const files = entry.files;
    const directories = entry.directories;
    const modifiedAt = entry.modifiedAt;
    if (
      path !== requestedPaths[index] ||
      typeof exists !== "boolean" ||
      !isNonNegativeInteger(bytes) ||
      !isNonNegativeInteger(files) ||
      !isNonNegativeInteger(directories) ||
      (modifiedAt !== null && typeof modifiedAt !== "string")
    ) {
      throw new Error("storage helper returned an invalid usage entry");
    }
    return { path, exists, bytes, files, directories, modifiedAt };
  });
}

function parsePruneHelperResult(raw: unknown): StorageHelperPruneResult {
  if (!isRecord(raw) || raw.mode !== "prune") {
    throw new Error("storage helper returned an invalid prune result");
  }
  const removedCount = raw.removedCount;
  const keptCount = raw.keptCount;
  const reclaimedBytes = raw.reclaimedBytes;
  const removed = raw.removed;
  const truncated = raw.truncated;
  if (
    !isNonNegativeInteger(removedCount) ||
    !isNonNegativeInteger(keptCount) ||
    !isNonNegativeInteger(reclaimedBytes) ||
    !Array.isArray(removed) ||
    typeof truncated !== "boolean"
  ) {
    throw new Error("storage helper returned an invalid prune result");
  }
  const entries: StoragePruneEntry[] = removed.map((entry) => {
    if (
      !isRecord(entry) ||
      typeof entry.name !== "string" ||
      typeof entry.path !== "string" ||
      !isNonNegativeInteger(entry.bytes) ||
      typeof entry.modifiedAt !== "string"
    ) {
      throw new Error("storage helper returned an invalid prune entry");
    }
    return {
      name: entry.name,
      path: entry.path,
      bytes: entry.bytes,
      modifiedAt: entry.modifiedAt,
    };
  });
  return { removedCount, keptCount, reclaimedBytes, removed: entries, truncated };
}

function parseVolumeInspectHelperResult(raw: unknown): StorageHelperVolumeInspectResult {
  if (!isRecord(raw) || raw.mode !== "volume-inspect" || !Array.isArray(raw.entries)) {
    throw new Error("storage helper returned an invalid volume inspection result");
  }
  const totalBytes = raw.totalBytes;
  const truncated = raw.truncated;
  if (!isNonNegativeInteger(totalBytes) || typeof truncated !== "boolean") {
    throw new Error("storage helper returned an invalid volume inspection result");
  }
  const entries: StorageVolumeEntry[] = raw.entries.map((entry) => {
    if (
      !isRecord(entry) ||
      typeof entry.name !== "string" ||
      entry.name === "" ||
      !isVolumeEntryType(entry.type) ||
      !isNonNegativeInteger(entry.bytes) ||
      (entry.modifiedAt !== null && typeof entry.modifiedAt !== "string")
    ) {
      throw new Error("storage helper returned an invalid volume inspection entry");
    }
    return {
      name: entry.name,
      type: entry.type,
      bytes: entry.bytes,
      modifiedAt: entry.modifiedAt,
    };
  });
  return { totalBytes, entries, truncated };
}

function isVolumeEntryType(value: unknown): value is StorageVolumeEntryType {
  return value === "file" || value === "directory" || value === "symlink" || value === "other";
}

class BoundedOutput {
  readonly #limit: number;
  readonly #chunks: string[] = [];
  #size = 0;
  #overflowed = false;

  constructor(limit: number) {
    this.#limit = limit;
  }

  push(text: string): void {
    if (text === "" || this.#overflowed) return;
    const remaining = this.#limit - this.#size;
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes > remaining) {
      this.#overflowed = true;
      return;
    }
    this.#chunks.push(text);
    this.#size += bytes;
  }

  get overflowed(): boolean {
    return this.#overflowed;
  }

  text(): string {
    return this.#chunks.join("");
  }
}

function findResultLine(output: string): string | undefined {
  const markerIndex = output.lastIndexOf(STORAGE_HELPER_RESULT_MARKER);
  if (markerIndex === -1) return undefined;
  const rest = output.slice(markerIndex + STORAGE_HELPER_RESULT_MARKER.length);
  const newline = rest.indexOf("\n");
  return (newline === -1 ? rest : rest.slice(0, newline)).trim();
}

function cleanOutput(output: string): string {
  return output
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .slice(-8)
    .join("\n");
}

async function waitWithTimeout(
  container: { wait: () => Promise<{ StatusCode?: number }> },
  timeoutMs: number,
): Promise<{ exitCode: number | null; timedOut: boolean }> {
  const wait = container
    .wait()
    .then((result) => result.StatusCode ?? null)
    .catch(() => null);

  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
  });

  try {
    const outcome = await Promise.race([wait, timeout]);
    if (outcome === "timeout") {
      return { exitCode: null, timedOut: true };
    }
    return { exitCode: outcome, timedOut: false };
  } finally {
    clearTimeout(timer);
  }
}

async function settleStream(streamClosed: Promise<void> | undefined): Promise<void> {
  if (streamClosed === undefined) return;
  await Promise.race([streamClosed, delay(1_000)]);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
