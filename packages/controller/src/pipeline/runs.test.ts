import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DeployRunNotFoundError,
  DeployRunStore,
  InvalidDeployRunIdError,
  RUN_LOG_FILENAME,
  RUN_META_FILENAME,
  RUNS_DIRNAME,
} from "./runs.ts";

let directory: string;
let runs: DeployRunStore;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "deployer-runs-"));
  runs = new DeployRunStore(directory);
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

async function writeRawRun(
  runId: string,
  meta: Record<string, unknown>,
  logs: string,
): Promise<void> {
  const runDir = join(directory, RUNS_DIRNAME, runId);
  await mkdir(runDir, { recursive: true, mode: 0o700 });
  await writeFile(join(runDir, RUN_META_FILENAME), `${JSON.stringify(meta, null, 2)}\n`);
  await writeFile(join(runDir, RUN_LOG_FILENAME), logs);
}

describe("DeployRunStore", () => {
  it("reports active runs only while a run in this process is still running", async () => {
    const runId = randomUUID();
    const otherDirectory = await mkdtemp(join(tmpdir(), "deployer-runs-other-"));
    try {
      const other = new DeployRunStore(otherDirectory);
      expect(runs.hasActive()).toBe(false);

      const writer = await runs.start({ runId, kind: "apply" });
      expect(runs.hasActive()).toBe(true);
      expect(new DeployRunStore(directory).hasActive()).toBe(true);
      expect(other.hasActive()).toBe(false);

      await writer.finish({ status: "success" });
      expect(runs.hasActive()).toBe(false);
    } finally {
      await rm(otherDirectory, { recursive: true, force: true });
    }
  });

  it("persists a running run, appends logs incrementally and flushes before finishing", async () => {
    const runId = randomUUID();
    const writer = await runs.start({ runId, kind: "apply" });

    const running = await runs.get(runId);
    expect(running).toMatchObject({
      runId,
      kind: "apply",
      status: "running",
      commit: null,
      finishedAt: null,
      nextRun: null,
    });
    expect(Number.isNaN(Date.parse(running.startedAt))).toBe(false);

    writer.append("line 1\n");
    await writer.flush();

    const observer = new DeployRunStore(directory);
    await expect(observer.get(runId)).resolves.toMatchObject({
      status: "running",
      logs: "line 1\n",
    });
    await expect(observer.list()).resolves.toMatchObject([{ runId, status: "running" }]);

    const commit = "abcdef1234567890abcdef1234567890abcdef12";
    await writer.setCommit(commit);
    await expect(runs.get(runId)).resolves.toMatchObject({
      status: "running",
      commit,
      logs: "line 1\n",
    });

    writer.append("line 2\n");
    writer.append("line 3\n");
    const finished = await writer.finish({ status: "success" });
    expect(finished).toMatchObject({
      runId,
      kind: "apply",
      status: "success",
      commit,
    });
    expect(finished.finishedAt).not.toBeNull();
    expect(Number.isNaN(Date.parse(finished.finishedAt ?? ""))).toBe(false);

    const stored = await runs.get(runId);
    expect(stored.status).toBe("success");
    expect(stored.logs).toBe("line 1\nline 2\nline 3\n");
    expect(stored.finishedAt).toBe(finished.finishedAt);

    const listed = await runs.list();
    expect(listed).toEqual([
      {
        runId,
        kind: "apply",
        status: "success",
        commit,
        startedAt: running.startedAt,
        finishedAt: finished.finishedAt,
        nextRun: null,
      },
    ]);
    expect(listed[0]).not.toHaveProperty("logs");
  });

  it("lists summaries newest first and keeps failed runs", async () => {
    const older = randomUUID();
    const newer = randomUUID();

    const first = await runs.start({
      runId: older,
      kind: "apply",
      startedAt: "2026-01-01T00:00:00.000Z",
    });
    first.append("first run\n");
    await first.finish({ status: "failed", commit: null });

    const second = await runs.start({
      runId: newer,
      kind: "redeploy",
      startedAt: "2026-01-02T00:00:00.000Z",
    });
    await second.setCommit("fedcba9876543210");
    second.append("second run\n");
    await second.finish({ status: "success" });

    const listed = await runs.list();
    expect(listed.map((run) => run.runId)).toEqual([newer, older]);
    expect(listed[0]).toMatchObject({
      runId: newer,
      kind: "redeploy",
      status: "success",
      commit: "fedcba9876543210",
    });
    expect(listed[1]).toMatchObject({
      runId: older,
      kind: "apply",
      status: "failed",
      commit: null,
    });
    await expect(runs.get(older)).resolves.toMatchObject({ logs: "first run\n" });
  });

  it("rejects invalid run ids without touching paths and reports unknown runs", async () => {
    const invalidIds = [
      "",
      "..",
      "../escape",
      ".hidden",
      "a/b",
      "not-a-uuid",
      "550e8400-e29b-41d4-a716-44665544000g",
    ];
    for (const runId of invalidIds) {
      await expect(runs.get(runId)).rejects.toBeInstanceOf(InvalidDeployRunIdError);
    }
    await expect(runs.start({ runId: "../escape", kind: "apply" })).rejects.toBeInstanceOf(
      InvalidDeployRunIdError,
    );
    await expect(runs.list()).resolves.toEqual([]);

    const unknown = randomUUID();
    await expect(runs.get(unknown)).rejects.toBeInstanceOf(DeployRunNotFoundError);
    await expect(runs.get(unknown)).rejects.toThrow(`deploy run "${unknown}" not found`);
  });

  it("marks stale running records failed on read and during startup recovery", async () => {
    const staleId = randomUUID();
    const finishedId = randomUUID();
    await writeRawRun(
      staleId,
      {
        runId: staleId,
        kind: "apply",
        status: "running",
        commit: "abc123",
        startedAt: "2026-01-01T00:00:00.000Z",
        finishedAt: null,
      },
      "partial output\n",
    );
    await writeRawRun(
      finishedId,
      {
        runId: finishedId,
        kind: "redeploy",
        status: "success",
        commit: "def456",
        startedAt: "2026-01-02T00:00:00.000Z",
        finishedAt: "2026-01-02T00:00:05.000Z",
      },
      "already done\n",
    );

    const repaired = await runs.get(staleId);
    expect(repaired.status).toBe("failed");
    expect(repaired.commit).toBe("abc123");
    expect(repaired.finishedAt).not.toBeNull();
    expect(repaired.logs).toContain("partial output\n");
    expect(repaired.logs).toContain("interrupted by controller restart");

    const persisted = JSON.parse(
      await readFile(join(directory, RUNS_DIRNAME, staleId, RUN_META_FILENAME), "utf8"),
    ) as { status: string; finishedAt: string | null };
    expect(persisted.status).toBe("failed");
    expect(persisted.finishedAt).toBe(repaired.finishedAt);

    const untouched = await runs.get(finishedId);
    expect(untouched.status).toBe("success");
    expect(untouched.logs).toBe("already done\n");

    const staleAtStartup = randomUUID();
    await writeRawRun(
      staleAtStartup,
      {
        runId: staleAtStartup,
        kind: "redeploy",
        status: "running",
        commit: null,
        startedAt: "2026-01-03T00:00:00.000Z",
        finishedAt: null,
      },
      "before restart\n",
    );

    await expect(runs.recoverInterrupted()).resolves.toBe(1);
    await expect(runs.get(staleAtStartup)).resolves.toMatchObject({ status: "failed" });
    const listed = await runs.list();
    expect(listed.every((run) => run.status !== "running")).toBe(true);
  });

  it("persists the next run declared when finishing and defaults old records to null", async () => {
    const runId = randomUUID();
    const nextRun = {
      at: "2026-03-01T00:00:00.000Z",
      reason: "nightly",
      declaredByRunId: runId,
      declaredAt: "2026-02-01T00:00:00.000Z",
    };
    const writer = await runs.start({ runId, kind: "redeploy" });
    await writer.finish({ status: "success", commit: "abc123", nextRun });

    const stored = await runs.get(runId);
    expect(stored.nextRun).toEqual(nextRun);
    const reloaded = new DeployRunStore(directory);
    await expect(reloaded.get(runId)).resolves.toMatchObject({ nextRun });
    const raw = JSON.parse(
      await readFile(join(directory, RUNS_DIRNAME, runId, RUN_META_FILENAME), "utf8"),
    ) as { nextRun: unknown };
    expect(raw.nextRun).toEqual(nextRun);

    const legacyId = randomUUID();
    await writeRawRun(
      legacyId,
      {
        runId: legacyId,
        kind: "apply",
        status: "success",
        commit: null,
        startedAt: "2026-01-01T00:00:00.000Z",
        finishedAt: "2026-01-01T00:00:05.000Z",
      },
      "legacy\n",
    );
    await expect(runs.get(legacyId)).resolves.toMatchObject({ nextRun: null });

    const invalidId = randomUUID();
    await writeRawRun(
      invalidId,
      {
        runId: invalidId,
        kind: "apply",
        status: "success",
        commit: null,
        startedAt: "2026-01-01T00:00:00.000Z",
        finishedAt: "2026-01-01T00:00:05.000Z",
        nextRun: { at: "not-a-date" },
      },
      "invalid\n",
    );
    await expect(runs.get(invalidId)).rejects.toThrow(/ISO-8601/);
  });

  it("prunes runs beyond both count and age while protecting active and corrupt entries", async () => {
    const now = new Date("2026-04-01T00:00:00.000Z");
    const ids = {
      oldest: randomUUID(),
      older: randomUUID(),
      boundary: randomUUID(),
      recent: randomUUID(),
      active: randomUUID(),
    };
    const writeRun = async (
      runId: string,
      startedAt: string,
      status: "success" | "failed" | "running" = "success",
    ): Promise<void> => {
      await writeRawRun(
        runId,
        {
          runId,
          kind: "apply",
          status,
          commit: null,
          startedAt,
          finishedAt: status === "running" ? null : startedAt,
        },
        `${runId}\n`,
      );
    };

    await writeRun(ids.oldest, "2026-01-01T00:00:00.000Z"); // beyond count + old
    await writeRun(ids.older, "2026-02-01T00:00:00.000Z"); // beyond count + old
    await writeRun(ids.boundary, "2026-03-02T00:00:00.000Z"); // exactly 30 days, kept
    await writeRun(ids.recent, "2026-03-31T00:00:00.000Z"); // recent, kept
    // Active running run is old and beyond count but must never be removed.
    const activeWriter = await runs.start({
      runId: ids.active,
      kind: "apply",
      startedAt: "2025-12-01T00:00:00.000Z",
    });

    // Corrupt entries are ignored: invalid directory name and invalid metadata.
    const runsRoot = join(directory, RUNS_DIRNAME);
    await mkdir(join(runsRoot, "not-a-uuid"), { recursive: true });
    const corruptId = randomUUID();
    await mkdir(join(runsRoot, corruptId), { recursive: true });
    await writeFile(join(runsRoot, corruptId, RUN_META_FILENAME), "{bad json\n");

    const result = await runs.prune({ keepCount: 1, maxAgeDays: 30, now });
    expect(result.removed.sort()).toEqual([ids.older, ids.oldest].sort());
    expect(result.count).toBe(2);

    await expect(runs.get(ids.boundary)).resolves.toMatchObject({ status: "success" });
    await expect(runs.get(ids.recent)).resolves.toMatchObject({ status: "success" });
    await expect(runs.get(ids.oldest)).rejects.toBeInstanceOf(DeployRunNotFoundError);
    await expect(runs.get(ids.older)).rejects.toBeInstanceOf(DeployRunNotFoundError);
    expect(await runs.get(ids.active)).toMatchObject({ status: "running" });
    await expect(readFile(join(runsRoot, corruptId, RUN_META_FILENAME), "utf8")).resolves.toBe(
      "{bad json\n",
    );

    await activeWriter.finish({ status: "success" });
  });

  it("validates prune options", async () => {
    await expect(runs.prune({ keepCount: 0, maxAgeDays: 30 })).rejects.toThrow(/keepCount/);
    await expect(runs.prune({ keepCount: 1, maxAgeDays: 0 })).rejects.toThrow(/maxAgeDays/);
    await expect(runs.prune({ keepCount: 1, maxAgeDays: 30, now: "not-a-date" })).rejects.toThrow(
      /valid date/,
    );
  });
});
