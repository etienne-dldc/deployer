import type { NextRunInput, ScheduledRun } from "@dldc/deployer-api";
import { DurableJsonFile } from "../state/durable-json-file.ts";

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
 * Runs stage `setNextRun`/`clearNextRun` calls under their run id. The apply
 * pipeline commits a pending declaration whenever the run completes, including
 * failed and timed-out runs; runs that never called either method leave the
 * persisted schedule untouched. The controller scheduler polls this store and
 * atomically claims due schedules with `claimDue` before triggering a redeploy.
 */
export class ScheduleStore {
  readonly rootDir: string;
  readonly path: string;
  readonly #file: DurableJsonFile<ScheduledRun | null>;
  #pending = new Map<string, ScheduledRun | null>();

  constructor(rootDir: string) {
    this.rootDir = rootDir;
    this.#file = new DurableJsonFile<ScheduledRun | null>({
      directory: rootDir,
      filename: SCHEDULE_STATE_FILENAME,
      label: "schedule state",
      version: 1,
      fields: ["nextRun"],
      empty: () => null,
      createError: (message) => new ScheduleValidationError(message),
      parse: (document, { path }) => parseScheduleDocument(document, path),
      serialize: (nextRun) => ({ nextRun }),
    });
    this.path = this.#file.path;
  }

  /** Read the persisted next run; a missing file means none. */
  async current(): Promise<ScheduledRun | null> {
    return cloneScheduledRun(await this.#file.read());
  }

  /** Clear the persisted next run (an explicit operator action). */
  async clear(): Promise<ScheduledRun | null> {
    await this.#file.write(null);
    return null;
  }

  /**
   * Atomically claim and clear a due persisted run.
   *
   * When the persisted `nextRun.at` is at or before `now`, this clears
   * `schedule.json` and returns the claimed declaration in one serialized
   * read-modify-write. Otherwise it leaves the file untouched and returns
   * `null`. Claiming before triggering ensures concurrent timer ticks or a
   * controller restart cannot fire the same occurrence twice.
   */
  async claimDue(now: Date): Promise<ScheduledRun | null> {
    let claimed: ScheduledRun | null = null;
    await this.#file.update((current) => {
      if (current === null || Date.parse(current.at) > now.getTime()) {
        return current;
      }
      claimed = current;
      return null;
    });
    return cloneScheduledRun(claimed);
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
   * run never called either method. The apply pipeline calls this once the run
   * completes, regardless of whether the run succeeded, failed or timed out.
   */
  async commitPending(runId: string): Promise<ScheduledRun | null | undefined> {
    if (!this.#pending.has(runId)) return undefined;
    const pending = this.#pending.get(runId) ?? null;
    await this.#file.write(pending);
    this.#pending.delete(runId);
    return cloneScheduledRun(pending);
  }

  /** Drop a run's staged declaration without persisting it. */
  discardPending(runId: string): void {
    this.#pending.delete(runId);
  }
}

function parseScheduleDocument(
  document: Record<string, unknown>,
  path: string,
): ScheduledRun | null {
  try {
    return parseScheduledRun(document.nextRun, `schedule state ${path} nextRun`);
  } catch (error) {
    throw new ScheduleValidationError(errorMessage(error));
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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
