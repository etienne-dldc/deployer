import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { NextRunInput, ScheduledRun } from "@dldc/deployer-api";

/** State file at the controller root; separate from `services/<name>/`. */
export const SCHEDULE_STATE_FILENAME = "schedule.json";

const MAX_REASON_CHARS = 500;

/** Raised when a next-run declaration or persisted schedule is invalid. */
export class ScheduleValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScheduleValidationError";
  }
}

/** Validate and canonicalize a run's next-run declaration. */
export function normalizeNextRunInput(
  input: unknown,
  options: { declaredByRunId?: string; declaredAt?: string } = {},
): ScheduledRun {
  if (!isRecord(input)) {
    throw new ScheduleValidationError("next run must be a JSON object");
  }
  for (const field of Object.keys(input)) {
    if (field !== "at" && field !== "reason") {
      throw new ScheduleValidationError(`next run: unknown field ${JSON.stringify(field)}`);
    }
  }

  const at = normalizeTimestamp(input.at, "next run at");
  const scheduled: ScheduledRun = { at };
  if (input.reason !== undefined) {
    if (typeof input.reason !== "string") {
      throw new ScheduleValidationError("next run reason must be a string");
    }
    const reason = input.reason.trim();
    if (reason === "") {
      throw new ScheduleValidationError("next run reason must be a non-empty string");
    }
    if (reason.length > MAX_REASON_CHARS) {
      throw new ScheduleValidationError(
        `next run reason must be at most ${String(MAX_REASON_CHARS)} characters`,
      );
    }
    if (hasControlCharacter(reason)) {
      throw new ScheduleValidationError("next run reason contains control characters");
    }
    scheduled.reason = reason;
  }
  if (options.declaredByRunId !== undefined) {
    scheduled.declaredByRunId = options.declaredByRunId;
  }
  if (options.declaredAt !== undefined) {
    scheduled.declaredAt = options.declaredAt;
  }
  return scheduled;
}

/** Parse a persisted `nextRun` value from schedule state or a run record. */
export function parseScheduledRun(value: unknown, label: string): ScheduledRun | null {
  if (value === null) return null;
  if (!isRecord(value)) {
    throw new ScheduleValidationError(`${label} must be an object or null`);
  }
  for (const field of Object.keys(value)) {
    if (
      field !== "at" &&
      field !== "reason" &&
      field !== "declaredByRunId" &&
      field !== "declaredAt"
    ) {
      throw new ScheduleValidationError(`${label}: unknown field ${JSON.stringify(field)}`);
    }
  }
  let scheduled: ScheduledRun;
  try {
    scheduled = normalizeNextRunInput({
      at: value.at,
      ...(value.reason === undefined ? {} : { reason: value.reason }),
    });
  } catch (error) {
    throw new ScheduleValidationError(`${label} is invalid: ${errorMessage(error)}`);
  }
  if (value.declaredByRunId !== undefined) {
    if (typeof value.declaredByRunId !== "string" || value.declaredByRunId === "") {
      throw new ScheduleValidationError(`${label} declaredByRunId must be a non-empty string`);
    }
    scheduled.declaredByRunId = value.declaredByRunId;
  }
  if (value.declaredAt !== undefined) {
    scheduled.declaredAt = normalizeTimestamp(value.declaredAt, `${label} declaredAt`);
  }
  return scheduled;
}

/**
 * Persisted next scheduled run under `<rootDir>/schedule.json`.
 *
 * Runs stage `setNextRun`/`clearNextRun` calls under their run id. Only the
 * apply pipeline commits a pending declaration after the run succeeds, so a
 * failed or timed-out run cannot replace the persisted schedule. The controller
 * does not trigger scheduled runs itself; this store only records and exposes
 * the next-run value for an external scheduler.
 */
export class ScheduleStore {
  readonly rootDir: string;
  readonly path: string;
  #pending = new Map<string, ScheduledRun | null>();
  #tail: Promise<unknown> = Promise.resolve();

  constructor(rootDir: string) {
    this.rootDir = rootDir;
    this.path = join(rootDir, SCHEDULE_STATE_FILENAME);
  }

  /** Read the persisted next run; a missing file means none. */
  current(): Promise<ScheduledRun | null> {
    return this.#exclusive(async () => cloneScheduledRun(await this.#readDisk()));
  }

  /** Clear the persisted next run (an explicit operator action). */
  clear(): Promise<ScheduledRun | null> {
    return this.#exclusive(async () => {
      await this.#writeDisk(null);
      return null;
    });
  }

  /** Stage a run's next-run declaration; `null` clears the schedule. */
  setPending(runId: string, input: NextRunInput | null): void {
    if (typeof runId !== "string" || runId === "") {
      throw new ScheduleValidationError("run id must be a non-empty string");
    }
    if (input === null) {
      this.#pending.set(runId, null);
      return;
    }
    const declaredAt = new Date().toISOString();
    const scheduled = normalizeNextRunInput(input, { declaredByRunId: runId, declaredAt });
    this.#pending.set(runId, scheduled);
  }

  /** Inspect a run's pending declaration without changing it. */
  pending(runId: string): ScheduledRun | null | undefined {
    if (!this.#pending.has(runId)) return undefined;
    const pending = this.#pending.get(runId) ?? null;
    return cloneScheduledRun(pending);
  }

  /**
   * Persist a run's staged declaration and clear it. Returns `undefined` when
   * the run never called setNextRun/clearNextRun, `null` when it cleared, or
   * the committed scheduled run. The previous state is left untouched when the
   * run never called either method.
   */
  commitPending(runId: string): Promise<ScheduledRun | null | undefined> {
    return this.#exclusive(async () => {
      if (!this.#pending.has(runId)) return undefined;
      const pending = this.#pending.get(runId) ?? null;
      await this.#writeDisk(pending);
      this.#pending.delete(runId);
      return cloneScheduledRun(pending);
    });
  }

  /** Drop a run's staged declaration without persisting it. */
  discardPending(runId: string): void {
    this.#pending.delete(runId);
  }

  #exclusive<T>(task: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(task, task);
    this.#tail = result.catch(() => undefined);
    return result;
  }

  async #readDisk(): Promise<ScheduledRun | null> {
    let content: string;
    try {
      content = await readFile(this.path, "utf8");
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch {
      throw new ScheduleValidationError(`schedule state ${this.path} is not valid JSON`);
    }

    if (!isRecord(parsed)) {
      throw new ScheduleValidationError(`schedule state ${this.path} must be a JSON object`);
    }
    for (const field of Object.keys(parsed)) {
      if (field !== "version" && field !== "nextRun") {
        throw new ScheduleValidationError(
          `schedule state ${this.path}: unknown field ${JSON.stringify(field)}`,
        );
      }
    }
    if (parsed.version !== 1) {
      throw new ScheduleValidationError(
        `schedule state ${this.path} has unsupported version ${JSON.stringify(parsed.version)}; expected 1`,
      );
    }
    try {
      return parseScheduledRun(parsed.nextRun, `schedule state ${this.path} nextRun`);
    } catch (error) {
      throw new ScheduleValidationError(errorMessage(error));
    }
  }

  async #writeDisk(nextRun: ScheduledRun | null): Promise<void> {
    await mkdir(this.rootDir, { recursive: true, mode: 0o700 });
    const temp = join(this.rootDir, `.${SCHEDULE_STATE_FILENAME}.${randomUUID()}.tmp`);
    try {
      await writeFile(temp, `${JSON.stringify({ version: 1, nextRun }, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      await chmod(temp, 0o600);
      await rename(temp, this.path);
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
  }
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if ((code < 32 && code !== 9 && code !== 10 && code !== 13) || code === 127) return true;
  }
  return false;
}

function normalizeTimestamp(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new ScheduleValidationError(`${label} must be a non-empty ISO-8601 timestamp`);
  }
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) {
    throw new ScheduleValidationError(`${label} must be a valid ISO-8601 timestamp`);
  }
  return new Date(parsed).toISOString();
}

function cloneScheduledRun(scheduled: ScheduledRun | null): ScheduledRun | null {
  return scheduled === null ? null : { ...scheduled };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNotFound(error: unknown): boolean {
  return (
    typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT"
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
