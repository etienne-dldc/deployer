import { randomUUID } from "node:crypto";
import { chmod, mkdir, open, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import type { ScheduledRun } from "@dldc/deployer-api";
import { parseScheduledRun } from "../schedule/store.ts";

export const RUNS_DIRNAME = "runs";
export const RUN_META_FILENAME = "meta.json";
export const RUN_LOG_FILENAME = "logs.txt";

const INTERRUPTED_LOG_LINE = "[error] deploy run interrupted by controller restart\n";
const RUN_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Active runs in this process, keyed by their directory so a second store
 * instance over the same root never mistakes a live run for a stale one.
 */
const ACTIVE_RUNS = new Set<string>();

export type DeployRunKind = "apply" | "redeploy";
export type DeployRunStatus = "running" | "success" | "failed";

export interface DeployRunSummary {
  runId: string;
  kind: DeployRunKind;
  status: DeployRunStatus;
  commit: string | null;
  startedAt: string;
  finishedAt: string | null;
  nextRun: ScheduledRun | null;
}

export interface DeployRun extends DeployRunSummary {
  logs: string;
}

export interface StartDeployRunInput {
  runId: string;
  kind: DeployRunKind;
  commit?: string | null;
  startedAt?: string;
}

export interface FinishDeployRunInput {
  status: "success" | "failed";
  commit?: string | null;
  nextRun?: ScheduledRun | null;
}

export interface PruneDeployRunsOptions {
  /** Number of newest runs always kept. */
  keepCount: number;
  /** Runs must also be older than this many days to be removed. */
  maxAgeDays: number;
  /** Reference time for age checks; defaults to now. */
  now?: Date | number | string;
}

export interface PruneDeployRunsResult {
  removed: string[];
  count: number;
}

export interface DeployRunWriter {
  /** Queue a log chunk; writes are serialized in call order. */
  append(text: string): void;
  /** Wait for queued writes and flush them to disk. */
  flush(): Promise<void>;
  /** Persist the commit once it exists while the run is still active. */
  setCommit(commit: string | null): Promise<void>;
  /** Flush the log, persist the final state and close the writer. */
  finish(input: FinishDeployRunInput): Promise<DeployRunSummary>;
}

/** Raised when a run id is not a canonical UUID. */
export class InvalidDeployRunIdError extends Error {
  constructor(runId: string) {
    super(`invalid deploy run id ${JSON.stringify(runId)}`);
    this.name = "InvalidDeployRunIdError";
  }
}

/** Raised when a valid run id has no persisted record. */
export class DeployRunNotFoundError extends Error {
  constructor(runId: string) {
    super(`deploy run "${runId}" not found`);
    this.name = "DeployRunNotFoundError";
  }
}

export function validateDeployRunId(runId: string): void {
  if (typeof runId !== "string" || !RUN_ID_PATTERN.test(runId)) {
    throw new InvalidDeployRunIdError(typeof runId === "string" ? runId : String(runId));
  }
}

function isValidDeployRunId(runId: string): boolean {
  return RUN_ID_PATTERN.test(runId);
}

/**
 * Persistent deploy run history under `<rootDir>/runs/<runId>/`.
 *
 * Each run has an atomically replaced `meta.json` and an append-only `logs.txt`.
 * The writer serializes log chunks so output keeps its exact order, and flushes
 * the log to disk before writing the final status. Runs left `running` by a
 * controller crash are marked failed on read or by `recoverInterrupted()`.
 */
export class DeployRunStore {
  readonly rootDir: string;
  readonly directory: string;
  #repairs = new Map<string, Promise<DeployRunSummary>>();

  constructor(rootDir: string) {
    this.rootDir = resolve(rootDir);
    this.directory = join(this.rootDir, RUNS_DIRNAME);
  }

  async start(input: StartDeployRunInput): Promise<DeployRunWriter> {
    validateDeployRunId(input.runId);
    if (input.kind !== "apply" && input.kind !== "redeploy") {
      throw new Error(`invalid deploy run kind ${JSON.stringify(input.kind)}`);
    }
    const commit = input.commit ?? null;
    if (commit !== null && typeof commit !== "string") {
      throw new Error("deploy run commit must be a string or null");
    }

    const initialMeta: DeployRunSummary = {
      runId: input.runId,
      kind: input.kind,
      status: "running",
      commit,
      startedAt: input.startedAt ?? new Date().toISOString(),
      finishedAt: null,
      nextRun: null,
    };

    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const runDir = this.#runDir(input.runId);
    await mkdir(runDir, { mode: 0o700 });

    const logPath = this.#logPath(input.runId);
    const handle = await open(logPath, "a", 0o600).catch(async (error: unknown) => {
      await rm(runDir, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    });
    try {
      await this.#writeMeta(input.runId, initialMeta);
    } catch (error) {
      await handle.close().catch(() => undefined);
      await rm(runDir, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }

    const activeKey = this.#runDir(input.runId);
    ACTIVE_RUNS.add(activeKey);

    let currentMeta = initialMeta;
    let finished = false;
    let tail: Promise<void> = Promise.resolve();
    let writeError: unknown = null;

    const append = (text: string): void => {
      if (text === "" || finished) return;
      tail = tail.then(async () => {
        if (writeError !== null) return;
        try {
          await handle.write(text, null, "utf8");
        } catch (error) {
          writeError = error;
        }
      });
    };

    const flush = async (): Promise<void> => {
      for (;;) {
        const pending = tail;
        await pending;
        if (pending === tail) break;
      }
      if (writeError !== null) throw writeError;
      await handle.sync();
    };

    const setCommit = async (nextCommit: string | null): Promise<void> => {
      if (finished) {
        throw new Error(`deploy run ${input.runId} is already finished`);
      }
      if (nextCommit !== null && typeof nextCommit !== "string") {
        throw new Error("deploy run commit must be a string or null");
      }
      const next: DeployRunSummary = { ...currentMeta, commit: nextCommit };
      await this.#writeMeta(input.runId, next);
      currentMeta = next;
    };

    const finish = async (update: FinishDeployRunInput): Promise<DeployRunSummary> => {
      if (finished) {
        throw new Error(`deploy run ${input.runId} is already finished`);
      }
      if (update.status !== "success" && update.status !== "failed") {
        throw new Error("finished deploy run status must be success or failed");
      }
      finished = true;

      let flushError: unknown = null;
      try {
        await flush();
      } catch (error) {
        flushError = error;
      }
      await handle.close().catch(() => undefined);

      const next: DeployRunSummary = {
        ...currentMeta,
        commit: update.commit !== undefined ? update.commit : currentMeta.commit,
        status: update.status,
        finishedAt: new Date().toISOString(),
        nextRun: update.nextRun === undefined ? currentMeta.nextRun : update.nextRun,
      };
      try {
        await this.#writeMeta(input.runId, next);
      } finally {
        ACTIVE_RUNS.delete(activeKey);
      }
      currentMeta = next;

      if (flushError !== null) throw flushError;
      return { ...next };
    };

    return { append, flush, setCommit, finish };
  }

  /** True while an apply/redeploy run in this process is still running. */
  hasActive(): boolean {
    const prefix = `${this.directory}${sep}`;
    for (const active of ACTIVE_RUNS) {
      if (active.startsWith(prefix)) return true;
    }
    return false;
  }

  /** Return run summaries newest first, repairing stale running records. */
  async list(): Promise<DeployRunSummary[]> {
    const entries = await this.#readRunEntries();
    const summaries: DeployRunSummary[] = [];

    for (const entry of entries) {
      let summary: DeployRunSummary | null;
      try {
        summary = await this.#readMeta(entry);
      } catch {
        // A partially created or corrupt run must not hide the rest of history.
        continue;
      }
      if (summary === null) continue;
      if (this.#isStale(summary)) {
        summary = await this.#repairStale(summary);
      }
      summaries.push({ ...summary });
    }

    summaries.sort(
      (a, b) => b.startedAt.localeCompare(a.startedAt) || b.runId.localeCompare(a.runId),
    );
    return summaries;
  }

  /** Return one run summary and its complete log output. */
  async get(runId: string): Promise<DeployRun> {
    validateDeployRunId(runId);
    let summary = await this.#readMeta(runId);
    if (summary === null) {
      throw new DeployRunNotFoundError(runId);
    }
    if (this.#isStale(summary)) {
      summary = await this.#repairStale(summary);
    }

    let logs = "";
    try {
      logs = await readFile(this.#logPath(runId), "utf8");
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
    return { ...summary, logs };
  }

  /**
   * Remove old finished runs. A run is removed only when it is both beyond
   * `keepCount` newest runs and older than `maxAgeDays` (the exact boundary is
   * kept). Active runs are never removed, and corrupt directories are ignored.
   */
  async prune(options: PruneDeployRunsOptions): Promise<PruneDeployRunsResult> {
    if (!Number.isInteger(options.keepCount) || options.keepCount < 1) {
      throw new Error("prune keepCount must be a positive integer");
    }
    if (!Number.isInteger(options.maxAgeDays) || options.maxAgeDays < 1) {
      throw new Error("prune maxAgeDays must be a positive integer");
    }
    const nowMs = resolveNowMs(options.now);
    const cutoffMs = nowMs - options.maxAgeDays * 24 * 60 * 60 * 1000;
    const entries = await this.#readRunEntries();
    const records: {
      runId: string;
      startedAtMs: number;
      startedAt: string;
      active: boolean;
    }[] = [];

    for (const runId of entries) {
      let summary: DeployRunSummary | null;
      try {
        summary = await this.#readMeta(runId);
      } catch {
        // Corrupt or partially created runs are ignored, never blindly deleted.
        continue;
      }
      if (summary === null) continue;
      const startedAtMs = Date.parse(summary.startedAt);
      if (!Number.isFinite(startedAtMs)) continue;
      records.push({
        runId,
        startedAtMs,
        startedAt: summary.startedAt,
        active: ACTIVE_RUNS.has(this.#runDir(runId)),
      });
    }

    records.sort(
      (a, b) =>
        b.startedAt.localeCompare(a.startedAt) ||
        b.startedAtMs - a.startedAtMs ||
        b.runId.localeCompare(a.runId),
    );

    const removed: string[] = [];
    for (const [index, record] of records.entries()) {
      if (record.active) continue;
      if (index < options.keepCount) continue;
      if (record.startedAtMs >= cutoffMs) continue;
      await rm(this.#runDir(record.runId), { recursive: true, force: true });
      removed.push(record.runId);
    }

    return { removed, count: removed.length };
  }

  /** Mark every stale running record as failed; returns how many changed. */
  async recoverInterrupted(): Promise<number> {
    const entries = await this.#readRunEntries();
    let recovered = 0;

    for (const entry of entries) {
      let summary: DeployRunSummary | null;
      try {
        summary = await this.#readMeta(entry);
      } catch {
        continue;
      }
      if (summary === null || !this.#isStale(summary)) continue;
      await this.#repairStale(summary);
      recovered += 1;
    }
    return recovered;
  }

  async #readRunEntries(): Promise<string[]> {
    let entries;
    try {
      entries = await readdir(this.directory, { withFileTypes: true });
    } catch (error) {
      if (isNotFound(error)) return [];
      throw error;
    }
    return entries
      .filter((entry) => entry.isDirectory() && isValidDeployRunId(entry.name))
      .map((entry) => entry.name);
  }

  #isStale(summary: DeployRunSummary): boolean {
    return summary.status === "running" && !ACTIVE_RUNS.has(this.#runDir(summary.runId));
  }

  #repairStale(summary: DeployRunSummary): Promise<DeployRunSummary> {
    const existing = this.#repairs.get(summary.runId);
    if (existing !== undefined) return existing;

    const task = this.#recheckAndRepair(summary).finally(() => {
      this.#repairs.delete(summary.runId);
    });
    this.#repairs.set(summary.runId, task);
    return task;
  }

  async #recheckAndRepair(candidate: DeployRunSummary): Promise<DeployRunSummary> {
    // A concurrent finish may have replaced the running meta after our first
    // read; re-read before marking so a completed run is never overwritten.
    const current = await this.#readMeta(candidate.runId);
    if (current === null) return candidate;
    if (current.status !== "running" || !this.#isStale(current)) return current;
    return this.#markInterrupted(current);
  }

  async #markInterrupted(summary: DeployRunSummary): Promise<DeployRunSummary> {
    const handle = await open(this.#logPath(summary.runId), "a", 0o600);
    try {
      await handle.write(INTERRUPTED_LOG_LINE, null, "utf8");
      await handle.sync();
    } finally {
      await handle.close().catch(() => undefined);
    }

    const next: DeployRunSummary = {
      ...summary,
      status: "failed",
      finishedAt: new Date().toISOString(),
    };
    await this.#writeMeta(summary.runId, next);
    return next;
  }

  async #readMeta(runId: string): Promise<DeployRunSummary | null> {
    let content: string;
    try {
      content = await readFile(this.#metaPath(runId), "utf8");
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
    return parseMeta(runId, content, this.#metaPath(runId));
  }

  async #writeMeta(runId: string, meta: DeployRunSummary): Promise<void> {
    const runDir = this.#runDir(runId);
    const temp = join(runDir, `.${RUN_META_FILENAME}.${randomUUID()}.tmp`);
    try {
      await writeFile(temp, serializeMeta(meta), { encoding: "utf8", mode: 0o600 });
      await chmod(temp, 0o600);
      await rename(temp, this.#metaPath(runId));
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  #runDir(runId: string): string {
    return join(this.directory, runId);
  }

  #metaPath(runId: string): string {
    return join(this.#runDir(runId), RUN_META_FILENAME);
  }

  #logPath(runId: string): string {
    return join(this.#runDir(runId), RUN_LOG_FILENAME);
  }
}

function serializeMeta(meta: DeployRunSummary): string {
  return `${JSON.stringify(
    {
      runId: meta.runId,
      kind: meta.kind,
      status: meta.status,
      commit: meta.commit,
      startedAt: meta.startedAt,
      finishedAt: meta.finishedAt,
      nextRun: meta.nextRun,
    },
    null,
    2,
  )}\n`;
}

function parseMeta(runId: string, content: string, path: string): DeployRunSummary {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new Error(`deploy run metadata ${path} is not valid JSON`);
  }

  if (!isRecord(parsed)) {
    throw new Error(`deploy run metadata ${path} must be a JSON object`);
  }

  const { kind, status, commit, startedAt, finishedAt } = parsed;
  if (parsed.runId !== runId) {
    throw new Error(`deploy run metadata ${path} has a mismatched runId`);
  }
  if (kind !== "apply" && kind !== "redeploy") {
    throw new Error(`deploy run metadata ${path} has an invalid kind`);
  }
  if (status !== "running" && status !== "success" && status !== "failed") {
    throw new Error(`deploy run metadata ${path} has an invalid status`);
  }
  if (commit !== null && typeof commit !== "string") {
    throw new Error(`deploy run metadata ${path} has an invalid commit`);
  }
  if (typeof startedAt !== "string") {
    throw new Error(`deploy run metadata ${path} has an invalid startedAt`);
  }
  if (finishedAt !== null && typeof finishedAt !== "string") {
    throw new Error(`deploy run metadata ${path} has an invalid finishedAt`);
  }

  let nextRun: ScheduledRun | null = null;
  if (parsed.nextRun !== undefined) {
    try {
      nextRun = parseScheduledRun(parsed.nextRun, `deploy run metadata ${path} nextRun`);
    } catch (error) {
      throw new Error(errorMessage(error));
    }
  }

  return {
    runId,
    kind,
    status,
    commit,
    startedAt,
    finishedAt,
    nextRun,
  };
}

function resolveNowMs(now: Date | number | string | undefined): number {
  if (now === undefined) return Date.now();
  const value =
    now instanceof Date ? now.getTime() : typeof now === "number" ? now : Date.parse(now);
  if (!Number.isFinite(value)) {
    throw new Error("prune now must be a valid date");
  }
  return value;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNotFound(error: unknown): boolean {
  return (
    typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT"
  );
}
