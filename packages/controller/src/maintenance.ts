import type { ImageManager, PruneUnusedImagesResult } from "./docker/images.ts";
import type { DeployRepository, CompactHistoryResult } from "./pipeline/repo.ts";
import type { DeployRunStore, PruneDeployRunsResult } from "./pipeline/runs.ts";

export const DEFAULT_MAINTENANCE_INTERVAL_MS = 6 * 60 * 60 * 1000;

export interface MaintenanceLogger {
  info(message: string): void;
  error(message: string): void;
}

export interface MaintenanceTimers {
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
  unref?(handle: unknown): void;
}

export interface MaintenanceOptions {
  runs: DeployRunStore;
  repository: DeployRepository;
  images: ImageManager;
  runRetentionCount: number;
  runRetentionDays: number;
  repoHistoryCount: number;
  imagePruneAgeDays: number;
  intervalMs?: number;
  /** True while an apply, redeploy or controller update is in progress. */
  isBusy: () => boolean | Promise<boolean>;
  now?: () => Date;
  logger?: MaintenanceLogger;
  timers?: MaintenanceTimers;
}

export interface MaintenanceResult {
  skipped: "busy" | "running" | null;
  removedRuns: PruneDeployRunsResult["removed"];
  history: CompactHistoryResult | null;
  images: PruneUnusedImagesResult | null;
  errors: string[];
}

export interface MaintenanceRunner {
  /** Run startup maintenance immediately, then schedule periodic passes. */
  start(): void;
  /** Stop future passes and wait for any pass in progress. */
  stop(): Promise<void>;
  /** Run one maintenance pass if no deploy/update is active. */
  runOnce(): Promise<MaintenanceResult>;
}

const defaultTimers: MaintenanceTimers = {
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  unref: (handle) => {
    (handle as { unref?: () => void }).unref?.();
  },
};

/**
 * Idle disk-maintenance runner: prune old deploy runs, compact the deploy
 * repository history and remove old unused Docker images. It never runs while
 * an apply/redeploy/update is in progress, and errors are logged, not fatal.
 */
export function createMaintenanceRunner(options: MaintenanceOptions): MaintenanceRunner {
  const intervalMs = options.intervalMs ?? DEFAULT_MAINTENANCE_INTERVAL_MS;
  if (!Number.isInteger(intervalMs) || intervalMs < 1) {
    throw new Error("maintenance intervalMs must be a positive integer");
  }
  const logger = options.logger ?? console;
  const timers = options.timers ?? defaultTimers;
  const now = options.now ?? (() => new Date());
  let started = false;
  let running = false;
  let timer: unknown;
  let active: Promise<unknown> | null = null;

  async function runPass(): Promise<MaintenanceResult> {
    const result: MaintenanceResult = {
      skipped: null,
      removedRuns: [],
      history: null,
      images: null,
      errors: [],
    };
    if (running) {
      result.skipped = "running";
      return result;
    }
    let busy: boolean;
    try {
      busy = await options.isBusy();
    } catch (error) {
      const message = `maintenance: could not determine controller activity: ${errorMessage(error)}`;
      result.errors.push(message);
      logger.error(message);
      result.skipped = "busy";
      return result;
    }
    if (busy) {
      result.skipped = "busy";
      return result;
    }

    running = true;
    try {
      try {
        const pruned = await options.runs.prune({
          keepCount: options.runRetentionCount,
          maxAgeDays: options.runRetentionDays,
          now: now(),
        });
        result.removedRuns = pruned.removed;
      } catch (error) {
        const message = `maintenance: run retention failed: ${errorMessage(error)}`;
        result.errors.push(message);
        logger.error(message);
      }

      try {
        result.history = await options.repository.compactHistory({
          keepCount: options.repoHistoryCount,
        });
      } catch (error) {
        const message = `maintenance: repository compaction failed: ${errorMessage(error)}`;
        result.errors.push(message);
        logger.error(message);
      }

      try {
        result.images = await options.images.pruneUnused({
          maxAgeDays: options.imagePruneAgeDays,
          now: now(),
        });
      } catch (error) {
        const message = `maintenance: image pruning failed: ${errorMessage(error)}`;
        result.errors.push(message);
        logger.error(message);
      }

      if (
        result.removedRuns.length > 0 ||
        result.history?.compacted === true ||
        (result.images !== null && result.images.removed > 0)
      ) {
        logger.info(
          `maintenance: removed ${String(result.removedRuns.length)} runs, compacted history ${result.history?.compacted === true ? "yes" : "no"}, removed ${String(result.images?.removed ?? 0)} images`,
        );
      }
      return result;
    } finally {
      running = false;
    }
  }

  function scheduleNext(): void {
    if (!started) return;
    const handle = timers.setTimeout(() => {
      timer = undefined;
      void tick();
    }, intervalMs);
    timer = handle;
    timers.unref?.(handle);
  }

  async function tick(): Promise<void> {
    if (!started) return;
    const task = runPass().catch((error: unknown) => {
      logger.error(`maintenance: unexpected failure: ${errorMessage(error)}`);
    });
    active = task;
    try {
      await task;
    } finally {
      if (active === task) active = null;
      scheduleNext();
    }
  }

  return {
    start() {
      if (started) return;
      started = true;
      void tick();
    },
    async stop() {
      started = false;
      if (timer !== undefined) {
        timers.clearTimeout(timer);
        timer = undefined;
      }
      await Promise.allSettled(active === null ? [] : [active]);
    },
    runOnce() {
      return runPass();
    },
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
