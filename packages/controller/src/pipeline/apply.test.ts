import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import type Docker from "dockerode";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RunTokenStore } from "../internal/tokens.ts";
import { ScheduleStore } from "../schedule/store.ts";
import { ObsoleteStore } from "../service/obsolete.ts";
import { DeployRepository } from "./repo.ts";
import type { RunDeployContainerOptions, RunDeployContainerResult } from "./run.ts";
import { DeployRunStore } from "./runs.ts";

const runDeployContainer = vi.hoisted(() =>
  vi.fn<
    (docker: unknown, options: RunDeployContainerOptions) => Promise<RunDeployContainerResult>
  >(),
);

vi.mock("./run.ts", () => ({
  DEFAULT_RUN_TIMEOUT_MS: 600_000,
  runDeployContainer,
}));

import { NoDeployHistoryError, createApplyService, type ApplyService } from "./apply.ts";

const exec = promisify(execFile);
const packageManifest = {
  name: "test-deploy",
  version: "0.0.0",
  type: "module",
  main: "index.js",
  deployer: { api: 2 },
};

let directory: string;
let repository: DeployRepository;
let obsolete: ObsoleteStore;
let runs: DeployRunStore;
let schedule: ScheduleStore;
let tokens: RunTokenStore;
let apply: ApplyService;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "deployer-apply-"));
  repository = new DeployRepository(join(directory, "repo"));
  obsolete = new ObsoleteStore(directory);
  runs = new DeployRunStore(directory);
  schedule = new ScheduleStore(directory);
  tokens = new RunTokenStore();
  runDeployContainer.mockReset();

  apply = createApplyService({
    docker: {} as Docker,
    rootDir: directory,
    repository,
    tokens,
    socketPath: join(directory, "run", "deployer.sock"),
    runnerImage: "deployer-runner-base:dev",
    obsolete,
    runs,
    schedule,
  });
});

async function seedHistory(): Promise<string> {
  return repository.commitWorktree(async (target) => {
    await writeFile(join(target, "package.json"), `${JSON.stringify(packageManifest)}\n`);
    await writeFile(join(target, "index.js"), "export default async () => {};\n");
  }, "initial deploy");
}

async function headSubject(): Promise<string> {
  const { stdout } = await exec("git", ["log", "-1", "--format=%s"], {
    cwd: repository.directory,
  });
  return stdout.trim();
}

async function treeOf(commit: string): Promise<string> {
  const { stdout } = await exec("git", ["rev-parse", `${commit}^{tree}`], {
    cwd: repository.directory,
  });
  return stdout.trim();
}

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe("apply obsolete set lifecycle", () => {
  it("commits the last staged set after a successful run", async () => {
    await obsolete.replace(["previous"]);
    runDeployContainer.mockImplementation(async (_docker, options) => {
      obsolete.setPending(options.runId, ["first"]);
      obsolete.setPending(options.runId, ["old-site", "old-site", "api-old"]);
      return { exitCode: 0, timedOut: false };
    });

    const result = await apply.apply({ tar: makePackage() });
    expect(result.status).toBe("success");
    await expect(obsolete.read()).resolves.toEqual(["api-old", "old-site"]);
    expect(obsolete.pending(result.runId)).toBeUndefined();
    expect(tokens.size).toBe(0);
  });

  it("discards staged names when the run exits non-zero", async () => {
    await obsolete.replace(["previous"]);
    runDeployContainer.mockImplementation(async (_docker, options) => {
      obsolete.setPending(options.runId, ["should-not-persist"]);
      return { exitCode: 1, timedOut: false };
    });

    const result = await apply.apply({ tar: makePackage() });
    expect(result.status).toBe("failed");
    await expect(obsolete.read()).resolves.toEqual(["previous"]);
    expect(obsolete.pending(result.runId)).toBeUndefined();
    expect(tokens.size).toBe(0);
  });

  it("discards staged names when the run times out", async () => {
    await obsolete.replace(["previous"]);
    runDeployContainer.mockImplementation(async (_docker, options) => {
      obsolete.setPending(options.runId, ["timed-out-mark"]);
      return { exitCode: null, timedOut: true };
    });

    const result = await apply.apply({ tar: makePackage() });
    expect(result.status).toBe("failed");
    expect(result.logs).toContain("timed out");
    await expect(obsolete.read()).resolves.toEqual(["previous"]);
    expect(obsolete.pending(result.runId)).toBeUndefined();
  });

  it("keeps the previous set when a successful run never calls setObsolete", async () => {
    await obsolete.replace(["previous"]);
    runDeployContainer.mockResolvedValue({ exitCode: 0, timedOut: false });

    const result = await apply.apply({ tar: makePackage() });
    expect(result.status).toBe("success");
    await expect(obsolete.read()).resolves.toEqual(["previous"]);
    expect(obsolete.pending(result.runId)).toBeUndefined();
  });
});

describe("redeploy", () => {
  it("re-runs the last stored package in a new commit with the same tree", async () => {
    const source = await seedHistory();
    const observed: {
      runId?: string;
      identityId?: string;
      identityCommit?: string;
      packageJson?: string;
      image?: string;
    } = {};

    runDeployContainer.mockImplementation(async (_docker, options) => {
      const identity = tokens.resolve(options.token);
      observed.runId = options.runId;
      observed.identityId = identity?.id;
      observed.identityCommit = identity?.commit;
      observed.image = options.image;
      observed.packageJson = await readFile(join(options.packageDir, "package.json"), "utf8");
      return { exitCode: 0, timedOut: false };
    });

    const result = await apply.redeploy({ message: "hourly image refresh" });

    expect(result.status).toBe("success");
    expect(result.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(result.commit).not.toBe(source);
    expect(observed).toEqual({
      runId: result.runId,
      identityId: result.runId,
      identityCommit: result.commit,
      image: "deployer-runner-base:dev",
      packageJson: `${JSON.stringify(packageManifest)}\n`,
    });
    await expect(repository.headCommit()).resolves.toBe(result.commit);
    await expect(treeOf(result.commit!)).resolves.toBe(await treeOf(source));
    await expect(headSubject()).resolves.toBe("hourly image refresh");
    expect(result.logs).toContain("redeploy started");
    expect(result.logs).toContain(`source ${source}`);
    expect(result.logs).toContain("redeploy succeeded");
    expect(tokens.size).toBe(0);
    await expect(runs.get(result.runId)).resolves.toMatchObject({
      runId: result.runId,
      kind: "redeploy",
      status: "success",
      commit: result.commit,
      logs: result.logs,
    });
  });

  it("defaults the redeploy commit message from the stored package.json", async () => {
    await seedHistory();
    runDeployContainer.mockResolvedValue({ exitCode: 0, timedOut: false });

    const result = await apply.redeploy();
    expect(result.status).toBe("success");
    await expect(headSubject()).resolves.toBe(`test-deploy@0.0.0 (${result.runId.slice(0, 8)})`);
  });

  it("falls back to redeploy <source short sha> without a stored package.json", async () => {
    const source = await repository.commitWorktree(async (target) => {
      await writeFile(join(target, "index.js"), "export default async () => {};\n");
    }, "initial deploy");
    runDeployContainer.mockResolvedValue({ exitCode: 0, timedOut: false });

    const result = await apply.redeploy();
    expect(result.status).toBe("success");
    await expect(headSubject()).resolves.toBe(`redeploy ${source.slice(0, 7)}`);
  });

  it("commits the staged obsolete set after a successful redeploy", async () => {
    await obsolete.replace(["previous"]);
    await seedHistory();
    runDeployContainer.mockImplementation(async (_docker, options) => {
      obsolete.setPending(options.runId, ["old-site", "old-site"]);
      return { exitCode: 0, timedOut: false };
    });

    const result = await apply.redeploy({ message: "refresh" });
    expect(result.status).toBe("success");
    await expect(obsolete.read()).resolves.toEqual(["old-site"]);
    expect(obsolete.pending(result.runId)).toBeUndefined();
  });

  it("keeps the new history commit but discards obsolete marks when the run fails or times out", async () => {
    await obsolete.replace(["previous"]);
    const source = await seedHistory();

    runDeployContainer.mockImplementationOnce(async (_docker, options) => {
      obsolete.setPending(options.runId, ["failed-mark"]);
      return { exitCode: 1, timedOut: false };
    });
    const failed = await apply.redeploy({ message: "failing redeploy" });
    expect(failed.status).toBe("failed");
    expect(failed.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(failed.commit).not.toBe(source);
    await expect(repository.headCommit()).resolves.toBe(failed.commit);
    await expect(obsolete.read()).resolves.toEqual(["previous"]);
    expect(obsolete.pending(failed.runId)).toBeUndefined();
    expect(tokens.size).toBe(0);
    await expect(runs.get(failed.runId)).resolves.toMatchObject({
      kind: "redeploy",
      status: "failed",
      commit: failed.commit,
      logs: failed.logs,
    });

    runDeployContainer.mockImplementationOnce(async (_docker, options) => {
      obsolete.setPending(options.runId, ["timed-out-mark"]);
      return { exitCode: null, timedOut: true };
    });
    const timedOut = await apply.redeploy({ message: "timed out redeploy" });
    expect(timedOut.status).toBe("failed");
    expect(timedOut.logs).toContain("timed out");
    await expect(obsolete.read()).resolves.toEqual(["previous"]);
    expect(obsolete.pending(timedOut.runId)).toBeUndefined();
    expect(tokens.size).toBe(0);
    const storedTimeout = await runs.get(timedOut.runId);
    expect(storedTimeout.status).toBe("failed");
    expect(storedTimeout.logs).toContain("timed out");
    expect(storedTimeout.logs).toBe(timedOut.logs);
  });

  it("rejects redeploy with no history without creating a commit or running", async () => {
    const failure = apply.redeploy({ message: "refresh" });
    await expect(failure).rejects.toBeInstanceOf(NoDeployHistoryError);
    await expect(failure).rejects.toThrow("no deploy history to redeploy");
    await expect(repository.headCommit()).resolves.toBeNull();
    expect(runDeployContainer).not.toHaveBeenCalled();
    expect(tokens.size).toBe(0);
    await expect(runs.list()).resolves.toEqual([]);
  });

  it("starts a redeploy and resolves with its running run id before it finishes", async () => {
    await seedHistory();
    let releaseContainer: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releaseContainer = resolve;
    });
    let markContainerStarted: (() => void) | undefined;
    const containerStarted = new Promise<void>((resolve) => {
      markContainerStarted = resolve;
    });
    runDeployContainer.mockImplementation(async (_docker, options) => {
      options.onOutput?.("working\n");
      markContainerStarted?.();
      await gate;
      return { exitCode: 0, timedOut: false };
    });

    const started = await apply.startRedeploy({ message: "async refresh" });
    await expect(runs.get(started.runId)).resolves.toMatchObject({
      runId: started.runId,
      kind: "redeploy",
      status: "running",
      commit: null,
      finishedAt: null,
    });

    await containerStarted;
    releaseContainer?.();
    await vi.waitFor(async () => {
      const finished = await runs.get(started.runId);
      expect(finished.status).toBe("success");
    });
    const finished = await runs.get(started.runId);
    expect(finished.logs).toContain("working");
    expect(finished.logs).toContain("redeploy succeeded");
    expect(tokens.size).toBe(0);
  });

  it("rejects starting a redeploy with no history without creating a run", async () => {
    const failure = apply.startRedeploy();
    await expect(failure).rejects.toBeInstanceOf(NoDeployHistoryError);
    await expect(repository.headCommit()).resolves.toBeNull();
    expect(runDeployContainer).not.toHaveBeenCalled();
    await expect(runs.list()).resolves.toEqual([]);
  });

  it("serializes apply and redeploy on the same queue", async () => {
    const order: string[] = [];
    let releaseFirst: (() => void) | undefined;
    let markStarted: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const firstStarted = new Promise<void>((resolve) => {
      markStarted = resolve;
    });

    runDeployContainer
      .mockImplementationOnce(async () => {
        order.push("apply-start");
        markStarted?.();
        await gate;
        order.push("apply-end");
        return { exitCode: 0, timedOut: false };
      })
      .mockImplementationOnce(async () => {
        order.push("redeploy-start");
        return { exitCode: 0, timedOut: false };
      });

    const first = apply.apply({ tar: makePackage(), message: "initial" });
    await firstStarted;
    const second = apply.redeploy({ message: "refresh" });
    expect(order).toEqual(["apply-start"]);

    releaseFirst?.();
    const [applyResult, redeployResult] = await Promise.all([first, second]);
    expect(order).toEqual(["apply-start", "apply-end", "redeploy-start"]);
    expect(applyResult.status).toBe("success");
    expect(redeployResult.status).toBe("success");
    expect(redeployResult.commit).not.toBe(applyResult.commit);
  });
});

describe("deploy run persistence", () => {
  it("records a successful apply and keeps the returned logs identical", async () => {
    runDeployContainer.mockImplementation(async (_docker, options) => {
      options.onOutput?.("package output\n");
      return { exitCode: 0, timedOut: false };
    });

    const result = await apply.apply({ tar: makePackage() });
    expect(result.status).toBe("success");
    expect(result.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(result.logs).toContain("package output\n");

    const stored = await runs.get(result.runId);
    expect(stored).toMatchObject({
      runId: result.runId,
      kind: "apply",
      status: "success",
      commit: result.commit,
      logs: result.logs,
    });
    expect(stored.finishedAt).not.toBeNull();

    const listed = await runs.list();
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      runId: result.runId,
      kind: "apply",
      status: "success",
      commit: result.commit,
    });
  });

  it("records failed and timed-out apply runs with their complete logs", async () => {
    runDeployContainer.mockResolvedValueOnce({ exitCode: 1, timedOut: false });
    const failed = await apply.apply({ tar: makePackage() });
    expect(failed.status).toBe("failed");
    expect(failed.logs).toContain("exited with code 1");
    await expect(runs.get(failed.runId)).resolves.toMatchObject({
      kind: "apply",
      status: "failed",
      commit: failed.commit,
      logs: failed.logs,
    });

    runDeployContainer.mockResolvedValueOnce({ exitCode: null, timedOut: true });
    const timedOut = await apply.apply({ tar: makePackage() });
    expect(timedOut.status).toBe("failed");
    expect(timedOut.logs).toContain("timed out");
    const stored = await runs.get(timedOut.runId);
    expect(stored.status).toBe("failed");
    expect(stored.logs).toBe(timedOut.logs);
  });

  it("exposes incremental logs and running status while the container executes", async () => {
    let streamedRunId: string | null = null;
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    runDeployContainer.mockImplementation(async (_docker, options) => {
      streamedRunId = options.runId;
      options.onOutput?.("streamed line 1\n");
      await gate;
      options.onOutput?.("streamed line 2\n");
      return { exitCode: 0, timedOut: false };
    });

    const pending = apply.apply({ tar: makePackage(), message: "streaming" });
    await vi.waitFor(() => {
      expect(streamedRunId).not.toBeNull();
    });
    const runId = streamedRunId as unknown as string;

    await vi.waitFor(async () => {
      const running = await runs.get(runId);
      expect(running.status).toBe("running");
      expect(running.finishedAt).toBeNull();
      expect(running.logs).toContain("apply started");
      expect(running.logs).toContain("streamed line 1");
    });

    const activeSummary = (await runs.list()).find((run) => run.runId === runId);
    expect(activeSummary).toMatchObject({ status: "running", finishedAt: null });

    release?.();
    const result = await pending;
    expect(result.status).toBe("success");
    const finished = await runs.get(result.runId);
    expect(finished.status).toBe("success");
    expect(finished.finishedAt).not.toBeNull();
    expect(finished.logs).toBe(result.logs);
    expect(finished.logs).toContain("streamed line 2");
  });
});

describe("next scheduled run lifecycle", () => {
  it("commits the staged next run after a successful apply and records it on the run", async () => {
    runDeployContainer.mockImplementation(async (_docker, options) => {
      schedule.setPending(options.runId, {
        at: "2026-03-01T00:00:00Z",
        reason: "nightly refresh",
      });
      return { exitCode: 0, timedOut: false };
    });

    const result = await apply.apply({ tar: makePackage() });
    expect(result.status).toBe("success");
    expect(result.logs).toContain("next run scheduled for 2026-03-01T00:00:00.000Z");

    const current = await schedule.current();
    expect(current).toMatchObject({
      at: "2026-03-01T00:00:00.000Z",
      reason: "nightly refresh",
      declaredByRunId: result.runId,
    });
    expect(current?.declaredAt).toEqual(expect.any(String));
    expect(schedule.pending(result.runId)).toBeUndefined();
    await expect(runs.get(result.runId)).resolves.toMatchObject({ nextRun: current });
  });

  it("commits the staged next run after a successful redeploy", async () => {
    await seedHistory();
    runDeployContainer.mockImplementation(async (_docker, options) => {
      schedule.setPending(options.runId, { at: "2026-03-02T00:00:00Z" });
      return { exitCode: 0, timedOut: false };
    });

    const result = await apply.redeploy();
    expect(result.status).toBe("success");
    await expect(schedule.current()).resolves.toMatchObject({
      at: "2026-03-02T00:00:00.000Z",
      declaredByRunId: result.runId,
    });
    await expect(runs.get(result.runId)).resolves.toMatchObject({
      nextRun: await schedule.current(),
    });
  });

  it("commits staged schedule changes on failed and timed-out runs", async () => {
    schedule.setPending("seed", { at: "2026-03-05T00:00:00Z" });
    await schedule.commitPending("seed");

    runDeployContainer.mockImplementationOnce(async (_docker, options) => {
      schedule.setPending(options.runId, { at: "2026-04-01T00:00:00Z" });
      return { exitCode: 1, timedOut: false };
    });
    const failed = await apply.apply({ tar: makePackage() });
    expect(failed.status).toBe("failed");
    expect(failed.logs).toContain("next run scheduled for 2026-04-01T00:00:00.000Z");
    expect(schedule.pending(failed.runId)).toBeUndefined();
    const failedSchedule = await schedule.current();
    expect(failedSchedule).toMatchObject({
      at: "2026-04-01T00:00:00.000Z",
      declaredByRunId: failed.runId,
    });
    await expect(runs.get(failed.runId)).resolves.toMatchObject({ nextRun: failedSchedule });

    runDeployContainer.mockImplementationOnce(async (_docker, options) => {
      schedule.setPending(options.runId, { at: "2026-05-01T00:00:00Z" });
      return { exitCode: null, timedOut: true };
    });
    const timedOut = await apply.apply({ tar: makePackage() });
    expect(timedOut.status).toBe("failed");
    expect(timedOut.logs).toContain("timed out");
    expect(timedOut.logs).toContain("next run scheduled for 2026-05-01T00:00:00.000Z");
    expect(schedule.pending(timedOut.runId)).toBeUndefined();
    const timedOutSchedule = await schedule.current();
    expect(timedOutSchedule).toMatchObject({
      at: "2026-05-01T00:00:00.000Z",
      declaredByRunId: timedOut.runId,
    });
    await expect(runs.get(timedOut.runId)).resolves.toMatchObject({ nextRun: timedOutSchedule });
  });

  it("commits staged schedule changes on failed and timed-out redeploys", async () => {
    await seedHistory();
    schedule.setPending("seed", { at: "2026-03-05T00:00:00Z" });
    await schedule.commitPending("seed");

    runDeployContainer.mockImplementationOnce(async (_docker, options) => {
      schedule.setPending(options.runId, { at: "2026-04-02T00:00:00Z" });
      return { exitCode: 1, timedOut: false };
    });
    const failed = await apply.redeploy();
    expect(failed.status).toBe("failed");
    const failedSchedule = await schedule.current();
    expect(failedSchedule).toMatchObject({
      at: "2026-04-02T00:00:00.000Z",
      declaredByRunId: failed.runId,
    });
    await expect(runs.get(failed.runId)).resolves.toMatchObject({ nextRun: failedSchedule });

    runDeployContainer.mockImplementationOnce(async (_docker, options) => {
      schedule.setPending(options.runId, null);
      return { exitCode: null, timedOut: true };
    });
    const timedOut = await apply.redeploy();
    expect(timedOut.status).toBe("failed");
    expect(timedOut.logs).toContain("next scheduled run cleared");
    await expect(schedule.current()).resolves.toBeNull();
    await expect(runs.get(timedOut.runId)).resolves.toMatchObject({ nextRun: null });
  });

  it("preserves the previous schedule when a failed run never declares one", async () => {
    schedule.setPending("seed", { at: "2026-03-05T00:00:00Z" });
    await schedule.commitPending("seed");

    runDeployContainer.mockResolvedValueOnce({ exitCode: 1, timedOut: false });
    const failed = await apply.apply({ tar: makePackage() });
    expect(failed.status).toBe("failed");
    expect(failed.logs).not.toContain("next scheduled run");
    await expect(schedule.current()).resolves.toMatchObject({ at: "2026-03-05T00:00:00.000Z" });
    await expect(runs.get(failed.runId)).resolves.toMatchObject({ nextRun: null });
  });

  it("supports clearing the schedule and leaves the previous value when never called", async () => {
    schedule.setPending("seed", { at: "2026-03-05T00:00:00Z" });
    await schedule.commitPending("seed");

    runDeployContainer.mockResolvedValueOnce({ exitCode: 0, timedOut: false });
    const untouched = await apply.apply({ tar: makePackage() });
    expect(untouched.status).toBe("success");
    expect(untouched.logs).not.toContain("next scheduled run cleared");
    expect(untouched.logs).not.toContain("next run scheduled");
    await expect(schedule.current()).resolves.toMatchObject({ at: "2026-03-05T00:00:00.000Z" });
    await expect(runs.get(untouched.runId)).resolves.toMatchObject({ nextRun: null });

    runDeployContainer.mockImplementationOnce(async (_docker, options) => {
      schedule.setPending(options.runId, null);
      return { exitCode: 0, timedOut: false };
    });
    const cleared = await apply.apply({ tar: makePackage() });
    expect(cleared.status).toBe("success");
    expect(cleared.logs).toContain("next scheduled run cleared");
    await expect(schedule.current()).resolves.toBeNull();
    await expect(runs.get(cleared.runId)).resolves.toMatchObject({ nextRun: null });
  });

  it("commits an explicit clear declared by a failed run", async () => {
    schedule.setPending("seed", { at: "2026-03-05T00:00:00Z" });
    await schedule.commitPending("seed");

    runDeployContainer.mockImplementationOnce(async (_docker, options) => {
      schedule.setPending(options.runId, null);
      return { exitCode: 1, timedOut: false };
    });
    const failed = await apply.apply({ tar: makePackage() });
    expect(failed.status).toBe("failed");
    expect(failed.logs).toContain("next scheduled run cleared");
    await expect(schedule.current()).resolves.toBeNull();
    await expect(runs.get(failed.runId)).resolves.toMatchObject({ nextRun: null });
  });
});

describe("deploy/update gating", () => {
  function guardedApply(guard: () => Promise<void>): ApplyService {
    return createApplyService({
      docker: {} as Docker,
      rootDir: directory,
      repository,
      tokens,
      socketPath: join(directory, "run", "deployer.sock"),
      runnerImage: "deployer-runner-base:dev",
      obsolete,
      runs,
      schedule,
      guard,
    });
  }

  it("tracks queued/running operations and runs the guard before starting", async () => {
    const guard = vi.fn(async () => undefined);
    const service = guardedApply(guard);
    let releaseRun: ((result: RunDeployContainerResult) => void) | undefined;
    const runGate = new Promise<RunDeployContainerResult>((resolve) => {
      releaseRun = resolve;
    });
    runDeployContainer.mockImplementationOnce(async () => await runGate);

    const pending = service.apply({ tar: makePackage() });
    await vi.waitFor(() => {
      expect(runDeployContainer).toHaveBeenCalledTimes(1);
    });
    expect(guard).toHaveBeenCalledTimes(1);
    expect(service.hasPendingOperations()).toBe(true);
    expect(runs.hasActive()).toBe(true);

    releaseRun?.({ exitCode: 0, timedOut: false });
    const result = await pending;
    expect(result.status).toBe("success");
    expect(service.hasPendingOperations()).toBe(false);
    expect(runs.hasActive()).toBe(false);
  });

  it("rejects a deploy when the guard blocks it and clears pending state", async () => {
    const service = guardedApply(async () => {
      throw new Error("controller update in progress");
    });

    await expect(service.apply({ tar: makePackage() })).rejects.toThrow(
      "controller update in progress",
    );
    expect(service.hasPendingOperations()).toBe(false);
    expect(runDeployContainer).not.toHaveBeenCalled();
  });
});

function makePackage(): Uint8Array {
  const entries = [
    { name: "package/package.json", content: `${JSON.stringify(packageManifest)}\n` },
    { name: "package/index.js", content: "export default async () => {};\n" },
  ];
  return new Uint8Array(gzipSync(makeTar(entries)));
}

function makeTar(entries: { name: string; content: string }[]): Buffer {
  const blocks: Buffer[] = [];

  for (const entry of entries) {
    const body = Buffer.from(entry.content);
    const header = Buffer.alloc(512);

    header.write(entry.name, 0, 100, "utf8");
    writeOctal(header, 100, 8, 0o644);
    writeOctal(header, 108, 8, 0);
    writeOctal(header, 116, 8, 0);
    writeOctal(header, 124, 12, body.length);
    writeOctal(header, 136, 12, 0);
    header.write("0", 156, 1, "utf8");
    header.write("ustar\0", 257, 6, "utf8");
    header.write("00", 263, 2, "utf8");
    writeChecksum(header);

    blocks.push(header, body);
    const padding = (512 - (body.length % 512)) % 512;
    if (padding !== 0) blocks.push(Buffer.alloc(padding));
  }

  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

function writeChecksum(header: Buffer): void {
  header.write("        ", 148, 8, "utf8");

  let checksum = 0;
  for (const byte of header) checksum += byte;

  writeOctal(header, 148, 7, checksum);
  header.write(" ", 155, 1, "utf8");
}

function writeOctal(buffer: Buffer, offset: number, length: number, value: number): void {
  buffer.write(`${value.toString(8).padStart(length - 1, "0")}\0`, offset, length, "utf8");
}
