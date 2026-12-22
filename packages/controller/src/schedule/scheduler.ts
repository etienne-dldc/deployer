import type { ScheduledRun } from "@dldc/deployer-api";
import { NoDeployHistoryError, type ApplyResult } from "../pipeline/apply.ts";
import type { ScheduleStore } from "./store.ts";

/** Default polling cadence for due next-run declarations. */
export const DEFAULT_SCHEDULER_POLL_INTERVAL_MS = 30_000;

export interface ScheduleSchedulerLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface ScheduleSchedulerTimers {
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface ScheduleSchedulerOptions {
  schedule: ScheduleStore;
  /** Re-run the last stored package, normally `apply.redeploy()`. */
  redeploy: () => Promise<ApplyResult>;
  /** Delay between polls; defaults to `DEFAULT_SCHEDULER_POLL_INTERVAL_MS`. */
  pollIntervalMs?: number;
  now?: () => Date;
  logger?: ScheduleSchedulerLogger;
  timers?: ScheduleSchedulerTimers;
}

export interface ScheduleScheduler {
  /** Check for a due schedule now, then poll on the configured interval. */
  start(): void;
  /** Stop future polls and wait for an in-progress tick/redeploy to settle. */
  stop(): Promise<void>;
  /**
   * Atomically claim and run one due schedule, if any. Safe to call
   * concurrently: the store claim lets only one caller trigger the run.
   */
  tick(): Promise<ScheduledRun | null>;
}

const defaultTimers: ScheduleSchedulerTimers = {
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * In-process scheduler for persisted `ctx.schedule.setNextRun` declarations.
 *
 * Each poll atomically claims a due schedule from `schedule.json` (clearing it
 * before the redeploy starts), then calls `redeploy()` through the normal
 * serialized apply queue. Claiming first means overlapping ticks or a restart
 * cannot trigger the same occurrence twice. A failed redeploy or missing
 * deploy history is logged and the claimed occurrence is not retried; the
 * package can still declare the next occurrence from its completed run.
 */
export function createScheduleScheduler(options: ScheduleSchedulerOptions): ScheduleScheduler {
  const schedule = options.schedule;
  const redeploy = options.redeploy;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_SCHEDULER_POLL_INTERVAL_MS;
  const now = options.now ?? (() => new Date());
  const logger = options.logger ?? console;
  const timers = options.timers ?? defaultTimers;
  const activeTicks = new Set<Promise<unknown>>();
  let started = false;
  let timer: unknown;

  function track<T>(promise: Promise<T>): Promise<T> {
    activeTicks.add(promise);
    void promise.then(
      () => activeTicks.delete(promise),
      () => activeTicks.delete(promise),
    );
    return promise;
  }

  async function tickOnce(): Promise<ScheduledRun | null> {
    let claimed: ScheduledRun | null;
    try {
      claimed = await schedule.claimDue(now());
    } catch (error) {
      logger.error(`scheduled run: failed to read or claim schedule: ${errorMessage(error)}`);
      return null;
    }

    if (claimed === null) return null;

    const label =
      claimed.reason === undefined
        ? `scheduled run for ${claimed.at}`
        : `scheduled run for ${claimed.at} (${claimed.reason})`;
    logger.info(`${label}: due, triggering redeploy of the last stored package`);

    try {
      const result = await redeploy();
      if (result.status === "success") {
        logger.info(`${label}: succeeded (run ${result.runId})`);
      } else {
        logger.error(`${label}: failed (run ${result.runId}); not retrying this occurrence`);
      }
    } catch (error) {
      if (error instanceof NoDeployHistoryError) {
        logger.error(
          `${label}: skipped because there is no deploy history; apply a package before relying on this schedule`,
        );
      } else {
        logger.error(`${label}: failed to trigger redeploy: ${errorMessage(error)}`);
      }
    }

    return claimed;
  }

  function tick(): Promise<ScheduledRun | null> {
    return track(tickOnce());
  }

  async function poll(): Promise<void> {
    if (!started) return;
    try {
      await tick();
    } catch (error) {
      logger.error(`scheduled run: poll failed: ${errorMessage(error)}`);
    } finally {
      if (started) {
        timer = timers.setTimeout(() => {
          timer = undefined;
          void poll();
        }, pollIntervalMs);
      }
    }
  }

  return {
    start() {
      if (started) return;
      started = true;
      void poll();
    },
    async stop() {
      started = false;
      if (timer !== undefined) {
        timers.clearTimeout(timer);
        timer = undefined;
      }
      await Promise.allSettled(activeTicks);
    },
    tick,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
