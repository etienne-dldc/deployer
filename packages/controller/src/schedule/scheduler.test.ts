import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApplyResult } from "../pipeline/apply.ts";
import { NoDeployHistoryError } from "../pipeline/apply.ts";
import {
  DEFAULT_SCHEDULER_POLL_INTERVAL_MS,
  createScheduleScheduler,
  type ScheduleSchedulerLogger,
  type ScheduleSchedulerTimers,
} from "./scheduler.ts";
import { ScheduleStore } from "./store.ts";

let rootDir: string;
let schedule: ScheduleStore;

beforeEach(async () => {
  rootDir = await mkdtemp(join(tmpdir(), "deployer-scheduler-"));
  schedule = new ScheduleStore(rootDir);
});

afterEach(async () => {
  await rm(rootDir, { recursive: true, force: true });
});

function result(status: ApplyResult["status"] = "success"): ApplyResult {
  return { runId: "run-1", commit: "commit-1", status, logs: "" };
}

function captureLogger(): {
  messages: Array<{ level: keyof ScheduleSchedulerLogger; message: string }>;
  logger: ScheduleSchedulerLogger;
} {
  const messages: Array<{ level: keyof ScheduleSchedulerLogger; message: string }> = [];
  return {
    messages,
    logger: {
      info: (message) => messages.push({ level: "info", message }),
      warn: (message) => messages.push({ level: "warn", message }),
      error: (message) => messages.push({ level: "error", message }),
    },
  };
}

async function seedSchedule(at: string, reason?: string): Promise<void> {
  schedule.setPending("seed-run", { at, ...(reason === undefined ? {} : { reason }) });
  await schedule.commitPending("seed-run");
}

interface ManualTimerTask {
  callback: () => void;
  delayMs: number;
  cleared: boolean;
  fired: boolean;
}

class ManualTimers implements ScheduleSchedulerTimers {
  readonly tasks: ManualTimerTask[] = [];

  setTimeout(callback: () => void, delayMs: number): unknown {
    const task: ManualTimerTask = { callback, delayMs, cleared: false, fired: false };
    this.tasks.push(task);
    return task;
  }

  clearTimeout(handle: unknown): void {
    (handle as ManualTimerTask).cleared = true;
  }

  pending(): ManualTimerTask[] {
    return this.tasks.filter((task) => !task.cleared && !task.fired);
  }
}

describe("schedule scheduler", () => {
  it("does not trigger a run before the persisted nextRun is due", async () => {
    await seedSchedule("2026-03-01T00:01:00Z", "nightly");
    const redeploy = vi.fn(async () => result());
    const scheduler = createScheduleScheduler({
      schedule,
      redeploy,
      now: () => new Date("2026-03-01T00:00:00Z"),
      logger: captureLogger().logger,
    });

    await expect(scheduler.tick()).resolves.toBeNull();
    expect(redeploy).not.toHaveBeenCalled();
    await expect(schedule.current()).resolves.toMatchObject({
      at: "2026-03-01T00:01:00.000Z",
      reason: "nightly",
    });
  });

  it("triggers redeploy once when due and does not repeat after the claim", async () => {
    await seedSchedule("2026-03-01T00:00:00Z", "nightly");
    const redeploy = vi.fn(async () => result());
    const scheduler = createScheduleScheduler({
      schedule,
      redeploy,
      now: () => new Date("2026-03-01T00:00:00Z"),
      logger: captureLogger().logger,
    });

    await expect(scheduler.tick()).resolves.toMatchObject({
      at: "2026-03-01T00:00:00.000Z",
      reason: "nightly",
    });
    expect(redeploy).toHaveBeenCalledTimes(1);
    await expect(schedule.current()).resolves.toBeNull();

    await expect(scheduler.tick()).resolves.toBeNull();
    expect(redeploy).toHaveBeenCalledTimes(1);
  });

  it("claims and clears the due schedule before invoking redeploy", async () => {
    await seedSchedule("2026-03-01T00:00:00Z", "nightly");
    let persistedDuringRedeploy: unknown = "not-checked";
    const redeploy = vi.fn(async () => {
      persistedDuringRedeploy = await new ScheduleStore(rootDir).current();
      return result();
    });
    const scheduler = createScheduleScheduler({
      schedule,
      redeploy,
      now: () => new Date("2026-03-01T00:00:00Z"),
      logger: captureLogger().logger,
    });

    await scheduler.tick();
    expect(redeploy).toHaveBeenCalledTimes(1);
    expect(persistedDuringRedeploy).toBeNull();
    await expect(schedule.current()).resolves.toBeNull();
  });

  it("persists the next declaration made while the scheduled run completes", async () => {
    await seedSchedule("2026-03-01T00:00:00Z", "daily backups");
    const redeploy = vi.fn(async () => {
      schedule.setPending("scheduled-run", {
        at: "2026-03-02T00:00:00Z",
        reason: "next daily backup",
      });
      await schedule.commitPending("scheduled-run");
      return result("failed");
    });
    const scheduler = createScheduleScheduler({
      schedule,
      redeploy,
      now: () => new Date("2026-03-01T00:00:00Z"),
      logger: captureLogger().logger,
    });

    await scheduler.tick();
    await expect(schedule.current()).resolves.toMatchObject({
      at: "2026-03-02T00:00:00.000Z",
      reason: "next daily backup",
      declaredByRunId: "scheduled-run",
    });
  });

  it("logs no deploy history without crashing or retrying the claimed occurrence", async () => {
    await seedSchedule("2026-03-01T00:00:00Z");
    const { logger, messages } = captureLogger();
    const redeploy = vi.fn(async () => {
      throw new NoDeployHistoryError();
    });
    const scheduler = createScheduleScheduler({
      schedule,
      redeploy,
      now: () => new Date("2026-03-01T00:00:00Z"),
      logger,
    });

    await expect(scheduler.tick()).resolves.toMatchObject({ at: "2026-03-01T00:00:00.000Z" });
    expect(redeploy).toHaveBeenCalledTimes(1);
    expect(messages).toContainEqual({
      level: "error",
      message: expect.stringContaining("no deploy history"),
    });
    await expect(schedule.current()).resolves.toBeNull();

    await expect(scheduler.tick()).resolves.toBeNull();
    expect(redeploy).toHaveBeenCalledTimes(1);
  });

  it("logs a failed redeploy result without retrying the claimed occurrence", async () => {
    await seedSchedule("2026-03-01T00:00:00Z");
    const { logger, messages } = captureLogger();
    const redeploy = vi.fn(async () => result("failed"));
    const scheduler = createScheduleScheduler({
      schedule,
      redeploy,
      now: () => new Date("2026-03-01T00:00:00Z"),
      logger,
    });

    await scheduler.tick();
    expect(messages).toContainEqual({
      level: "error",
      message: expect.stringContaining("not retrying this occurrence"),
    });
    await expect(schedule.current()).resolves.toBeNull();
    await expect(scheduler.tick()).resolves.toBeNull();
    expect(redeploy).toHaveBeenCalledTimes(1);
  });

  it("polls on the configured interval after a thrown redeploy error instead of tight-looping", async () => {
    await seedSchedule("2026-03-01T00:00:00Z");
    const timers = new ManualTimers();
    const { logger, messages } = captureLogger();
    const redeploy = vi.fn(async () => {
      throw new Error("docker unavailable");
    });
    const scheduler = createScheduleScheduler({
      schedule,
      redeploy,
      pollIntervalMs: 5_000,
      now: () => new Date("2026-03-01T00:00:00Z"),
      logger,
      timers,
    });

    try {
      scheduler.start();
      await vi.waitFor(() => {
        expect(timers.pending()).toHaveLength(1);
      });
      expect(redeploy).toHaveBeenCalledTimes(1);
      expect(timers.tasks[0]).toMatchObject({ delayMs: 5_000, cleared: false, fired: false });
      expect(messages).toContainEqual({
        level: "error",
        message: expect.stringContaining("docker unavailable"),
      });
      await expect(schedule.current()).resolves.toBeNull();

      const next = timers.pending()[0];
      next.fired = true;
      next.callback();
      await vi.waitFor(() => {
        expect(timers.tasks).toHaveLength(2);
      });
      expect(timers.tasks[1]).toMatchObject({ delayMs: 5_000, cleared: false, fired: false });
      expect(redeploy).toHaveBeenCalledTimes(1);
    } finally {
      await scheduler.stop();
    }
    expect(timers.pending()).toHaveLength(0);
  });

  it("uses a sensible default poll interval", () => {
    expect(DEFAULT_SCHEDULER_POLL_INTERVAL_MS).toBe(30_000);
  });

  it("triggers only once when ticks overlap", async () => {
    await seedSchedule("2026-03-01T00:00:00Z");
    let releaseRedeploy: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releaseRedeploy = resolve;
    });
    const redeploy = vi.fn(async () => {
      await gate;
      return result();
    });
    const scheduler = createScheduleScheduler({
      schedule,
      redeploy,
      now: () => new Date("2026-03-01T00:00:00Z"),
      logger: captureLogger().logger,
    });

    const first = scheduler.tick();
    const second = scheduler.tick();
    await expect(second).resolves.toBeNull();
    await vi.waitFor(() => {
      expect(redeploy).toHaveBeenCalledTimes(1);
    });

    releaseRedeploy?.();
    await expect(first).resolves.toMatchObject({ at: "2026-03-01T00:00:00.000Z" });
    expect(redeploy).toHaveBeenCalledTimes(1);
    await expect(schedule.current()).resolves.toBeNull();
  });
});
