import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ImageManager } from "./docker/images.ts";
import { createMaintenanceRunner } from "./maintenance.ts";
import { DeployRepository } from "./pipeline/repo.ts";
import { DeployRunStore } from "./pipeline/runs.ts";

describe("createMaintenanceRunner", () => {
  it("runs all maintenance steps when idle and survives individual failures", async () => {
    const root = await mkdtemp(join(tmpdir(), "deployer-maintenance-"));
    try {
      const runs = new DeployRunStore(root);
      const repository = new DeployRepository(join(root, "repo"));
      const logs: string[] = [];
      let prunedAge: number | undefined;
      const images = {
        pruneUnused: async (options?: { maxAgeDays?: number }) => {
          prunedAge = options?.maxAgeDays;
          return {
            scanned: 1,
            removed: 2,
            protected: 0,
            skippedRecent: 0,
            failed: 0,
            errors: [],
          };
        },
      } as unknown as ImageManager;

      const runner = createMaintenanceRunner({
        runs,
        repository,
        images,
        runRetentionCount: 5,
        runRetentionDays: 7,
        repoHistoryCount: 10,
        imagePruneAgeDays: 3,
        isBusy: () => false,
        logger: { info: (message) => logs.push(message), error: (message) => logs.push(message) },
      });

      const result = await runner.runOnce();
      expect(result.skipped).toBeNull();
      expect(result.images?.removed).toBe(2);
      expect(prunedAge).toBe(3);
      expect(result.history).toMatchObject({ compacted: false });
      expect(result.errors).toEqual([]);

      const failing = createMaintenanceRunner({
        runs,
        repository,
        images: {
          pruneUnused: async () => {
            throw new Error("docker boom");
          },
        } as unknown as ImageManager,
        runRetentionCount: 5,
        runRetentionDays: 7,
        repoHistoryCount: 10,
        imagePruneAgeDays: 3,
        isBusy: () => false,
        logger: { info: () => undefined, error: (message) => logs.push(message) },
      });
      const failed = await failing.runOnce();
      expect(failed.errors.join("\n")).toContain("image pruning failed");
      expect(logs.join("\n")).toContain("docker boom");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("skips while a deploy or update is active", async () => {
    const root = await mkdtemp(join(tmpdir(), "deployer-maintenance-busy-"));
    try {
      let pruneCalls = 0;
      const runner = createMaintenanceRunner({
        runs: new DeployRunStore(root),
        repository: new DeployRepository(join(root, "repo")),
        images: {
          pruneUnused: async () => {
            pruneCalls += 1;
            throw new Error("should not run");
          },
        } as unknown as ImageManager,
        runRetentionCount: 5,
        runRetentionDays: 7,
        repoHistoryCount: 10,
        imagePruneAgeDays: 3,
        isBusy: () => true,
        logger: { info: () => undefined, error: () => undefined },
      });
      const result = await runner.runOnce();
      expect(result.skipped).toBe("busy");
      expect(pruneCalls).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("unrefs periodic timers and stops them on shutdown", async () => {
    const root = await mkdtemp(join(tmpdir(), "deployer-maintenance-timers-"));
    try {
      const scheduled: { callback: () => void; delayMs: number }[] = [];
      const cleared: unknown[] = [];
      const unrefs: unknown[] = [];
      let passes = 0;
      const runner = createMaintenanceRunner({
        runs: new DeployRunStore(root),
        repository: new DeployRepository(join(root, "repo")),
        images: {
          pruneUnused: async () => {
            passes += 1;
            return {
              scanned: 0,
              removed: 0,
              protected: 0,
              skippedRecent: 0,
              failed: 0,
              errors: [],
            };
          },
        } as unknown as ImageManager,
        runRetentionCount: 5,
        runRetentionDays: 7,
        repoHistoryCount: 10,
        imagePruneAgeDays: 3,
        intervalMs: 1234,
        isBusy: () => false,
        logger: { info: () => undefined, error: () => undefined },
        timers: {
          setTimeout: (callback, delayMs) => {
            const handle = { delayMs };
            scheduled.push({ callback, delayMs });
            return handle;
          },
          clearTimeout: (handle) => cleared.push(handle),
          unref: (handle) => unrefs.push(handle),
        },
      });

      runner.start();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(passes).toBe(1);
      expect(scheduled).toHaveLength(1);
      expect(scheduled[0]?.delayMs).toBe(1234);
      expect(unrefs).toHaveLength(1);

      await runner.stop();
      expect(cleared).toHaveLength(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
