import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { StorageValidationError } from "./errors.ts";
import {
  isEqualOrUnder,
  readDirectoryBytes,
  readDiskUsage,
  validatePrunePath,
  validateStoragePath,
  validateVolumeName,
} from "./host-paths.ts";

const roots = ["/src/data", "/mnt/backups"];
const directories: string[] = [];

async function tempDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "deployer-storage-paths-"));
  directories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("storage host path validation", () => {
  it("allows roots and paths below them", () => {
    expect(validateStoragePath("/src/data", roots)).toBe("/src/data");
    expect(validateStoragePath("/src/data/app", roots)).toBe("/src/data/app");
    expect(validateStoragePath("/mnt/backups/db/daily", roots)).toBe("/mnt/backups/db/daily");
    expect(validatePrunePath("/src/data/app", roots)).toBe("/src/data/app");
    expect(isEqualOrUnder("/src/data2", "/src/data")).toBe(false);
    expect(isEqualOrUnder("/anything", "/")).toBe(true);
  });

  it("rejects relative, NUL, non-normalized, traversal and outside paths", () => {
    for (const invalid of [
      "src/data/app",
      "/src/data\0/app",
      "/src/data//app",
      "/src/data/app/",
      "/src/data/../etc",
      "/src/data/app/../secret",
      "/etc/passwd",
      "/src/data2/app",
      "",
    ]) {
      expect(() => validateStoragePath(invalid, roots)).toThrow(StorageValidationError);
    }
    expect(() => validateStoragePath(42, roots)).toThrow(StorageValidationError);
    expect(() => validateStoragePath("/src/data", [])).toThrow(StorageValidationError);
  });

  it("rejects pruning a configured root itself", () => {
    expect(() => validatePrunePath("/src/data", roots)).toThrow(/strictly below/);
    expect(() => validatePrunePath("/mnt/backups", roots)).toThrow(/strictly below/);
    expect(() => validatePrunePath("/src/data/app", ["/src/data", "/src/data/app"])).toThrow(
      /strictly below/,
    );
  });

  it("validates Docker volume names", () => {
    expect(validateVolumeName("pgdata")).toBe("pgdata");
    expect(validateVolumeName("app_data-1.2")).toBe("app_data-1.2");
    expect(validateVolumeName("a..b")).toBe("a..b");
    for (const invalid of ["", ".", "..", "../escape", "a/b", "a\0b", "-leading", "bad name"]) {
      expect(() => validateVolumeName(invalid)).toThrow(StorageValidationError);
    }
    expect(() => validateVolumeName(1)).toThrow(StorageValidationError);
  });
});

describe("controller filesystem helpers", () => {
  it("reads statfs usage for a temp directory", async () => {
    const directory = await tempDirectory();
    const usage = await readDiskUsage(directory);
    expect(usage.totalBytes).toBeGreaterThan(0);
    expect(usage.usedBytes).toBeGreaterThanOrEqual(0);
    expect(usage.freeBytes).toBeGreaterThanOrEqual(0);
    expect(Number.isFinite(usage.totalBytes)).toBe(true);
    expect(Number.isFinite(usage.usedBytes)).toBe(true);
    expect(Number.isFinite(usage.freeBytes)).toBe(true);
  });

  it("sums apparent bytes recursively without following symlinks", async () => {
    const directory = await tempDirectory();
    const outside = await tempDirectory();
    await mkdir(join(directory, "repo"), { recursive: true });
    await mkdir(join(directory, "runs", "r1"), { recursive: true });
    await mkdir(join(directory, "services"), { recursive: true });
    await writeFile(join(directory, "repo", "file.txt"), "12345");
    await writeFile(join(directory, "runs", "r1", "logs.txt"), "1234567");
    await writeFile(join(directory, "state.json"), "123");
    await writeFile(join(outside, "huge.bin"), Buffer.alloc(10_000));
    await symlink(outside, join(directory, "linked-outside"));

    const bytes = await readDirectoryBytes(directory);
    // 5 + 7 + 3 regular bytes, plus the symlink's own lstat size (not target).
    const linkSize = Buffer.byteLength(outside);
    expect(bytes).toBe(15 + linkSize);
    expect(bytes).toBeLessThan(15 + linkSize + 100);
  });

  it("returns 0 for a missing controller root", async () => {
    const directory = await tempDirectory();
    await expect(readDirectoryBytes(join(directory, "missing"))).resolves.toBe(0);
  });
});
