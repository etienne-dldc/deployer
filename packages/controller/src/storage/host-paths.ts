import { lstat, readdir, statfs } from "node:fs/promises";
import { posix } from "node:path";
import type { StorageDiskUsage } from "@dldc/deployer-sdk";
import { StorageValidationError } from "./errors.ts";

const VOLUME_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const MAX_SAFE_BYTES = Number.MAX_SAFE_INTEGER;

/**
 * Validate and normalize one allowed host path.
 *
 * Paths must be absolute, normalized POSIX paths without NUL, and must be equal
 * to or strictly below one configured storage root. Traversal (`..`) and
 * non-normalized spellings are rejected rather than silently normalized.
 */
export function validateStoragePath(
  raw: unknown,
  roots: readonly string[],
  label = "storage path",
): string {
  if (typeof raw !== "string") {
    throw new StorageValidationError(`${label} must be a string`);
  }
  if (raw === "") {
    throw new StorageValidationError(`${label} must not be empty`);
  }
  if (raw.includes("\0")) {
    throw new StorageValidationError(`${label} ${JSON.stringify(raw)} must not contain NUL`);
  }
  if (!posix.isAbsolute(raw)) {
    throw new StorageValidationError(
      `${label} ${JSON.stringify(raw)} must be an absolute POSIX path`,
    );
  }
  if (hasTraversalSegment(raw)) {
    throw new StorageValidationError(
      `${label} ${JSON.stringify(raw)} must not contain traversal segments`,
    );
  }
  const normalized = posix.resolve(raw);
  if (normalized !== raw) {
    throw new StorageValidationError(
      `${label} ${JSON.stringify(raw)} must be normalized (use ${JSON.stringify(normalized)})`,
    );
  }
  if (!isUnderAnyRoot(raw, roots)) {
    throw new StorageValidationError(
      `${label} ${JSON.stringify(raw)} is outside the configured storage roots (${roots.join(", ")})`,
    );
  }
  return raw;
}

/**
 * Validate a prune target: it must be allowed and strictly below a storage
 * root, never a configured root itself.
 */
export function validatePrunePath(raw: unknown, roots: readonly string[]): string {
  const path = validateStoragePath(raw, roots, "prune path");
  if (roots.includes(path)) {
    throw new StorageValidationError(
      `prune path ${JSON.stringify(path)} must be strictly below a configured storage root`,
    );
  }
  return path;
}

export function isUnderAnyRoot(path: string, roots: readonly string[]): boolean {
  return roots.some((root) => isEqualOrUnder(path, root));
}

export function isEqualOrUnder(path: string, root: string): boolean {
  if (root === "/") return path.startsWith("/");
  return path === root || path.startsWith(`${root}/`);
}

/** Validate a Docker volume name before any Docker API call. */
export function validateVolumeName(raw: unknown, label = "volume name"): string {
  if (typeof raw !== "string" || raw === "") {
    throw new StorageValidationError(`${label} must be a non-empty string`);
  }
  if (raw.includes("\0")) {
    throw new StorageValidationError(`${label} ${JSON.stringify(raw)} must not contain NUL`);
  }
  if (raw.includes("/")) {
    throw new StorageValidationError(`${label} ${JSON.stringify(raw)} must not contain '/'`);
  }
  if (raw === "." || raw === "..") {
    throw new StorageValidationError(`${label} ${JSON.stringify(raw)} must not contain traversal`);
  }
  if (!VOLUME_NAME.test(raw)) {
    throw new StorageValidationError(
      `${label} ${JSON.stringify(raw)} is invalid; expected ${VOLUME_NAME.source}`,
    );
  }
  return raw;
}

function hasTraversalSegment(path: string): boolean {
  return path.split("/").some((segment) => segment === "..");
}

/**
 * Read filesystem usage for the disk backing the controller root.
 *
 * `used` uses `(blocks - bfree) * bsize` and `free` uses `bavail * bsize` so
 * reserved blocks are not advertised as available to the controller. Values
 * are clamped to safe non-negative JavaScript numbers.
 */
export async function readDiskUsage(rootDir: string): Promise<StorageDiskUsage> {
  const stats = await statfs(rootDir);
  const blockSize = toBytes(stats.bsize);
  const total = toBytes(stats.blocks) * blockSize;
  const used = Math.max(0, toBytes(stats.blocks) - toBytes(stats.bfree)) * blockSize;
  const free = toBytes(stats.bavail) * blockSize;
  return {
    totalBytes: clampSafe(total),
    usedBytes: clampSafe(used),
    freeBytes: clampSafe(free),
  };
}

/**
 * Recursive apparent size of a controller-owned directory tree, without
 * following symlink directories. Missing roots return 0.
 */
export async function readDirectoryBytes(rootDir: string): Promise<number> {
  let rootStat;
  try {
    rootStat = await lstat(rootDir);
  } catch (error) {
    if (isMissing(error)) return 0;
    throw error;
  }
  return await sumPathBytes(rootDir, rootStat);
}

async function sumPathBytes(
  path: string,
  stats: { isDirectory(): boolean; size: number },
): Promise<number> {
  if (!stats.isDirectory()) {
    return Number.isFinite(stats.size) && stats.size > 0 ? stats.size : 0;
  }
  let total = 0;
  const entries = await readdir(path);
  for (const name of entries) {
    const child = posix.join(path, name);
    let childStats;
    try {
      childStats = await lstat(child);
    } catch (error) {
      if (isMissing(error)) continue;
      throw error;
    }
    total += await sumPathBytes(child, childStats);
  }
  return total;
}

function isMissing(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const code = (error as { code?: unknown }).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function toBytes(value: number | bigint): number {
  const number = typeof value === "bigint" ? Number(value) : value;
  return Number.isFinite(number) && number > 0 ? number : 0;
}

function clampSafe(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.min(Math.trunc(value), MAX_SAFE_BYTES);
}
