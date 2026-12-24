import type Docker from "dockerode";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  StoragePathUsage,
  StoragePruneOptions,
  StoragePruneResult,
  StorageUsageRequest,
  StorageVolumeUsage,
} from "@dldc/deployer-sdk";
import { StorageValidationError } from "./errors.ts";
import type { StorageHelperExecutor, StorageHelperPruneRequest } from "./helper.ts";
import { createStorageService } from "./service.ts";
import type { VolumeManager, VolumeRecord } from "./volumes.ts";

const directories: string[] = [];
const NOW = new Date("2026-01-10T12:00:00.000Z");

async function tempDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "deployer-storage-service-"));
  directories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

class FakeHelper implements StorageHelperExecutor {
  readonly usageCalls: string[][] = [];
  readonly pruneCalls: StorageHelperPruneRequest[] = [];
  pruneResult: Omit<StoragePruneResult, "path" | "dryRun"> = {
    removedCount: 0,
    keptCount: 0,
    reclaimedBytes: 0,
    removed: [],
    truncated: false,
  };

  async usage(paths: readonly string[]): Promise<StoragePathUsage[]> {
    this.usageCalls.push([...paths]);
    return paths.map((path) => ({
      path,
      exists: true,
      bytes: 10,
      files: 1,
      directories: 0,
      modifiedAt: "2026-01-01T00:00:00.000Z",
    }));
  }

  async prune(request: StorageHelperPruneRequest) {
    this.pruneCalls.push(request);
    return this.pruneResult;
  }
}

class FakeVolumes implements VolumeManager {
  readonly usageCalls: string[][] = [];
  readonly listCalls: number[] = [];
  readonly removeCalls: string[] = [];
  records: VolumeRecord[] = [];
  listError: Error | undefined;

  async listVolumes(): Promise<VolumeRecord[]> {
    this.listCalls.push(1);
    if (this.listError !== undefined) throw this.listError;
    return this.records;
  }

  async volumeUsage(names: readonly string[]): Promise<StorageVolumeUsage[]> {
    this.usageCalls.push([...names]);
    return names.map((name) => ({
      name,
      exists: false,
      driver: null,
      createdAt: null,
      inUse: false,
      usedBy: [],
    }));
  }

  async removeVolume(name: string) {
    this.removeCalls.push(name);
    return { name, deleted: true };
  }
}

function serviceFor(
  rootDir: string,
  overrides: {
    helper?: FakeHelper;
    volumes?: FakeVolumes;
    storageRoots?: string[];
    rootStatsDir?: string;
  } = {},
) {
  const helper = overrides.helper ?? new FakeHelper();
  const volumes = overrides.volumes ?? new FakeVolumes();
  const storageRoots = overrides.storageRoots ?? ["/src/data", "/mnt/backups"];
  const service = createStorageService({} as Docker, {
    rootDir: overrides.rootStatsDir ?? rootDir,
    storageRoots,
    runnerImage: "deployer-runner-base:test",
    defaults: {
      logMaxSizeBytes: 2048,
      logMaxFiles: 2,
      runRetentionCount: 10,
      runRetentionDays: 14,
      repoHistoryCount: 20,
      imagePruneAgeDays: 5,
    },
    helper,
    volumeManager: volumes,
    now: () => NOW,
  });
  return { service, helper, volumes };
}

describe("StorageService usage", () => {
  it("validates and dedupes requests, measuring paths and volumes in parallel", async () => {
    const root = await tempDirectory();
    const { service, helper, volumes } = serviceFor(root);

    const request: StorageUsageRequest = {
      paths: ["/src/data/app", "/src/data/app", "/mnt/backups/db"],
      volumes: ["pgdata", "pgdata", "cache"],
    };
    const usage = await service.usage(request);

    expect(usage.disk.totalBytes).toBeGreaterThan(0);
    expect(helper.usageCalls).toEqual([["/src/data/app", "/mnt/backups/db"]]);
    expect(volumes.usageCalls).toEqual([["pgdata", "cache"]]);
    expect(usage.paths.map((entry) => entry.path)).toEqual(["/src/data/app", "/mnt/backups/db"]);
    expect(usage.volumes.map((entry) => entry.name)).toEqual(["pgdata", "cache"]);
  });

  it("skips helper and volume calls when nothing is requested", async () => {
    const root = await tempDirectory();
    const { service, helper, volumes } = serviceFor(root);

    const usage = await service.usage({});
    expect(helper.usageCalls).toEqual([]);
    expect(volumes.usageCalls).toEqual([]);
    expect(usage.paths).toEqual([]);
    expect(usage.volumes).toEqual([]);
    expect(usage.disk.totalBytes).toBeGreaterThan(0);
  });

  it("rejects bad paths and volume names before any Docker/helper call", async () => {
    const root = await tempDirectory();
    const { service, helper, volumes } = serviceFor(root);

    const invalidRequests: unknown[] = [
      { paths: ["relative"] },
      { paths: ["/src/data/../etc"] },
      { paths: ["/src/data\0bad"] },
      { paths: ["/etc/passwd"] },
      { paths: ["/src/data2/app"] },
      { path: "/src/data" },
      { paths: "not-an-array" },
      { volumes: ["../escape"] },
      { volumes: ["a/b"] },
      { volumes: ["bad name"] },
      { volumes: "not-an-array" },
      { unknown: true },
    ];
    for (const request of invalidRequests) {
      await expect(service.usage(request as StorageUsageRequest)).rejects.toThrow(
        StorageValidationError,
      );
    }
    expect(helper.usageCalls).toEqual([]);
    expect(volumes.usageCalls).toEqual([]);

    // Both parts are validated before either is dispatched.
    await expect(service.usage({ paths: ["/src/data/app"], volumes: ["../bad"] })).rejects.toThrow(
      StorageValidationError,
    );
    expect(helper.usageCalls).toEqual([]);
    expect(volumes.usageCalls).toEqual([]);
  });
});

describe("StorageService prunePaths", () => {
  it("validates prune options before calling the helper", async () => {
    const root = await tempDirectory();
    const { service, helper } = serviceFor(root);

    const invalidOptions: unknown[] = [
      {},
      { path: "/src/data" },
      { path: "/src/data", keepNewest: 1 },
      { path: "/mnt/backups", keepNewest: 1 },
      { path: "/etc/passwd", keepNewest: 1 },
      { path: "/src/data/../etc", keepNewest: 1 },
      { path: "/src/data\0/app", keepNewest: 1 },
      { path: "/src/data/app" },
      { path: "/src/data/app", maxAgeDays: 0 },
      { path: "/src/data/app", maxAgeDays: 1.5 },
      { path: "/src/data/app", maxAgeDays: "7" },
      { path: "/src/data/app", keepNewest: -1 },
      { path: "/src/data/app", keepNewest: 1.5 },
      { path: "/src/data/app", keepNewest: 1, dryRun: "yes" },
      { path: "/src/data/app", keepNewest: 1, extra: true },
    ];
    for (const options of invalidOptions) {
      await expect(service.prunePaths(options as StoragePruneOptions)).rejects.toThrow(
        StorageValidationError,
      );
    }
    expect(helper.pruneCalls).toEqual([]);
  });

  it("passes validated options, default dryRun and controller time to the helper", async () => {
    const root = await tempDirectory();
    const { service, helper } = serviceFor(root);
    helper.pruneResult = {
      removedCount: 2,
      keptCount: 3,
      reclaimedBytes: 42,
      removed: [
        {
          name: "old",
          path: "/src/data/app/old",
          bytes: 42,
          modifiedAt: "2025-01-01T00:00:00.000Z",
        },
      ],
      truncated: false,
    };

    const result = await service.prunePaths({
      path: "/src/data/app",
      maxAgeDays: 7,
      keepNewest: 3,
    });
    expect(helper.pruneCalls).toEqual([
      {
        path: "/src/data/app",
        maxAgeDays: 7,
        keepNewest: 3,
        dryRun: false,
        nowMs: NOW.getTime(),
      },
    ]);
    expect(result).toEqual({
      path: "/src/data/app",
      dryRun: false,
      ...helper.pruneResult,
    });

    await service.prunePaths({ path: "/src/data/app", keepNewest: 0, dryRun: true });
    expect(helper.pruneCalls[1]).toEqual({
      path: "/src/data/app",
      keepNewest: 0,
      dryRun: true,
      nowMs: NOW.getTime(),
    });
  });

  it("preserves an empty missing-path helper result", async () => {
    const root = await tempDirectory();
    const { service, helper } = serviceFor(root);
    await expect(service.prunePaths({ path: "/src/data/app", maxAgeDays: 1 })).resolves.toEqual({
      path: "/src/data/app",
      dryRun: false,
      removedCount: 0,
      keptCount: 0,
      reclaimedBytes: 0,
      removed: [],
      truncated: false,
    });
    expect(helper.pruneCalls).toHaveLength(1);
  });
});

describe("StorageService public status and volumes", () => {
  it("computes disk, controller data bytes, volume counts and defaults from one snapshot", async () => {
    const root = await tempDirectory();
    const outside = await tempDirectory();
    await mkdir(join(root, "runs", "r1"), { recursive: true });
    await mkdir(join(root, "repo"), { recursive: true });
    await writeFile(join(root, "repo", "a.txt"), "12345");
    await writeFile(join(root, "runs", "r1", "logs.txt"), "1234567");
    await writeFile(join(outside, "huge.bin"), Buffer.alloc(10_000));
    await symlink(outside, join(root, "linked-outside"));

    const volumes = new FakeVolumes();
    volumes.records = [
      {
        name: "a",
        exists: true,
        driver: "local",
        createdAt: null,
        inUse: true,
        usedBy: ["container:app"],
      },
      {
        name: "b",
        exists: true,
        driver: "local",
        createdAt: "2026-01-01T00:00:00Z",
        inUse: false,
        usedBy: [],
      },
      {
        name: "c",
        exists: true,
        driver: "",
        createdAt: null,
        inUse: false,
        usedBy: [],
      },
    ];
    const { service } = serviceFor(root, { volumes });

    const status = await service.status();
    expect(status.disk.totalBytes).toBeGreaterThan(0);
    expect(status.controllerDataBytes).toBe(12 + Buffer.byteLength(outside));
    expect(status.volumeCount).toBe(3);
    expect(status.unusedVolumeCount).toBe(2);
    expect(status.defaults).toEqual({
      logMaxSizeBytes: 2048,
      logMaxFiles: 2,
      runRetentionCount: 10,
      runRetentionDays: 14,
      repoHistoryCount: 20,
      imagePruneAgeDays: 5,
      storageRoots: ["/src/data", "/mnt/backups"],
    });
    expect(volumes.listCalls).toHaveLength(1);

    await expect(service.listVolumes()).resolves.toEqual([
      {
        name: "a",
        driver: "local",
        createdAt: null,
        inUse: true,
        usedBy: ["container:app"],
      },
      {
        name: "b",
        driver: "local",
        createdAt: "2026-01-01T00:00:00Z",
        inUse: false,
        usedBy: [],
      },
      {
        name: "c",
        driver: "",
        createdAt: null,
        inUse: false,
        usedBy: [],
      },
    ]);
    expect(volumes.listCalls).toHaveLength(2);

    await expect(service.removeVolume("b")).resolves.toEqual({ name: "b", deleted: true });
    expect(volumes.removeCalls).toEqual(["b"]);
  });

  it("propagates status errors", async () => {
    const root = await tempDirectory();
    const volumes = new FakeVolumes();
    volumes.listError = new Error("docker unavailable");
    const { service, volumes: sameVolumes } = serviceFor(root, { volumes });
    await expect(service.status()).rejects.toThrow(/docker unavailable/);
    expect(sameVolumes.listCalls).toHaveLength(1);

    const missingRootService = serviceFor(root, {
      rootStatsDir: join(root, "missing-root"),
      volumes: new FakeVolumes(),
    }).service;
    await expect(missingRootService.status()).rejects.toThrow();
  });
});
