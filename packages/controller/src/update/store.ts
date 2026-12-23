import { DurableJsonFile } from "../state/durable-json-file.ts";

export const UPDATE_STATE_FILENAME = "update.json";

export type UpdateStateStatus = "idle" | "updating" | "succeeded" | "failed";

/** Persisted controller self-update outcome, shared by controller and helper. */
export interface UpdateRecord {
  status: UpdateStateStatus;
  updateId: string | null;
  fromVersion: string | null;
  toVersion: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  error: string | null;
  rolledBack: boolean | null;
}

export interface BeginUpdateInput {
  updateId: string;
  fromVersion: string;
  toVersion: string;
  startedAt?: string;
}

export interface FinishUpdateInput {
  status: "succeeded" | "failed";
  finishedAt?: string;
  error?: string | null;
  rolledBack?: boolean | null;
}

function emptyRecord(): UpdateRecord {
  return {
    status: "idle",
    updateId: null,
    fromVersion: null,
    toVersion: null,
    startedAt: null,
    finishedAt: null,
    error: null,
    rolledBack: null,
  };
}

/**
 * Durable self-update state under `<rootDir>/update.json`.
 *
 * The controller writes the initial `updating` record before launching the
 * detached helper. The helper (a separate container/process over the same data
 * directory) writes the terminal record, so the outcome survives the
 * controller restart and is visible to the replacement controller.
 */
export class UpdateStore {
  readonly rootDir: string;
  readonly path: string;
  readonly #file: DurableJsonFile<UpdateRecord>;

  constructor(rootDir: string) {
    this.rootDir = rootDir;
    this.#file = new DurableJsonFile<UpdateRecord>({
      directory: rootDir,
      filename: UPDATE_STATE_FILENAME,
      label: "update state",
      version: 1,
      fields: [
        "status",
        "updateId",
        "fromVersion",
        "toVersion",
        "startedAt",
        "finishedAt",
        "error",
        "rolledBack",
      ],
      empty: emptyRecord,
      createError: (message) => new Error(message),
      parse: (document, { path }) => parseRecord(document, path),
      serialize: (record) => ({ ...record }),
    });
    this.path = this.#file.path;
  }

  read(): Promise<UpdateRecord> {
    return this.#file.read();
  }

  async begin(input: BeginUpdateInput): Promise<UpdateRecord> {
    const record: UpdateRecord = {
      status: "updating",
      updateId: input.updateId,
      fromVersion: input.fromVersion,
      toVersion: input.toVersion,
      startedAt: input.startedAt ?? new Date().toISOString(),
      finishedAt: null,
      error: null,
      rolledBack: null,
    };
    await this.#file.write(record);
    return record;
  }

  /**
   * Write a terminal outcome for one update attempt. If a different/newer
   * attempt has replaced the record (or it already finished), leave it alone.
   */
  finish(updateId: string, input: FinishUpdateInput): Promise<UpdateRecord> {
    return this.#file.update((current) => {
      if (current.status !== "updating" || current.updateId !== updateId) return current;
      return {
        ...current,
        status: input.status,
        finishedAt: input.finishedAt ?? new Date().toISOString(),
        error: input.error ?? null,
        rolledBack: input.rolledBack ?? null,
      };
    });
  }
}

function parseRecord(document: Record<string, unknown>, path: string): UpdateRecord {
  const { status, updateId, fromVersion, toVersion, startedAt, finishedAt, error, rolledBack } =
    document;

  if (status !== "idle" && status !== "updating" && status !== "succeeded" && status !== "failed") {
    throw new Error(`update state ${path} has invalid status ${JSON.stringify(status)}`);
  }
  for (const [field, value] of [
    ["updateId", updateId],
    ["fromVersion", fromVersion],
    ["toVersion", toVersion],
    ["startedAt", startedAt],
    ["finishedAt", finishedAt],
    ["error", error],
  ] as const) {
    if (value !== null && typeof value !== "string") {
      throw new Error(`update state ${path} has invalid ${field}`);
    }
  }
  if (rolledBack !== null && typeof rolledBack !== "boolean") {
    throw new Error(`update state ${path} has invalid rolledBack`);
  }

  return {
    status,
    updateId: updateId as string | null,
    fromVersion: fromVersion as string | null,
    toVersion: toVersion as string | null,
    startedAt: startedAt as string | null,
    finishedAt: finishedAt as string | null,
    error: error as string | null,
    rolledBack: rolledBack as boolean | null,
  };
}
