import type { BackupMetadataEntry, BackupSnapshot, ServiceBackupState } from "@dldc/deployer-api";
import { DurableJsonFile } from "../state/durable-json-file.ts";

/** State file at the controller root; separate from `services/<name>/`. */
export const BACKUPS_STATE_FILENAME = "backups.json";

const SERVICE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const MAX_LABEL_CHARS = 500;
const MAX_REFERENCE_CHARS = 500;
const MAX_METADATA_ENTRIES = 50;
const MAX_METADATA_NAME_CHARS = 128;
const MAX_METADATA_VALUE_CHARS = 4096;

/** Raised when backup metadata input or persisted state is invalid. */
export class BackupValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BackupValidationError";
  }
}

/** Raised when a service has no recorded backup or restore state. */
export class BackupNotFoundError extends Error {
  constructor(service: string) {
    super(`backup state for service "${service}" not found`);
    this.name = "BackupNotFoundError";
  }
}

/** Validate and canonicalize a Docker service name used as a state key. */
export function validateBackupServiceName(service: unknown): string {
  if (typeof service !== "string" || service.trim() === "") {
    throw new BackupValidationError("service name must be a non-empty string");
  }
  if (!SERVICE_NAME.test(service)) {
    throw new BackupValidationError(
      `invalid service name ${JSON.stringify(service)}; expected a Docker service name`,
    );
  }
  return service;
}

export function normalizeBackupSnapshotInput(
  input: unknown,
  options: { recordedByRunId?: string; now?: string; allowRecordedByRunId?: boolean } = {},
): BackupSnapshot {
  const record = requireRecord(input, "backup snapshot");
  const allowedFields = options.allowRecordedByRunId
    ? ["at", "label", "reference", "metadata", "recordedByRunId"]
    : ["at", "label", "reference", "metadata"];
  rejectUnknownFields(record, allowedFields, "backup snapshot");

  const at =
    record.at === undefined
      ? (options.now ?? new Date().toISOString())
      : normalizeTimestamp(record.at, "backup snapshot at");

  const snapshot: BackupSnapshot = {
    at,
    metadata: normalizeMetadata(record.metadata),
  };

  if (record.label !== undefined) {
    snapshot.label = normalizeOptionalText(record.label, "backup snapshot label", MAX_LABEL_CHARS);
  }
  if (record.reference !== undefined) {
    snapshot.reference = normalizeOptionalText(
      record.reference,
      "backup snapshot reference",
      MAX_REFERENCE_CHARS,
    );
  }
  if (options.recordedByRunId !== undefined) {
    snapshot.recordedByRunId = options.recordedByRunId;
  } else if (options.allowRecordedByRunId && record.recordedByRunId !== undefined) {
    if (typeof record.recordedByRunId !== "string" || record.recordedByRunId === "") {
      throw new BackupValidationError("backup snapshot recordedByRunId must be a non-empty string");
    }
    snapshot.recordedByRunId = record.recordedByRunId;
  }

  return snapshot;
}

/**
 * Persisted per-service backup/restore metadata under `<rootDir>/backups.json`.
 *
 * Backups themselves stay user-owned; the controller only records the last
 * completed backup and restore metadata. Reads and writes are serialized and
 * writes use a temp file + rename so readers never see a torn file.
 */
export class BackupStore {
  readonly rootDir: string;
  readonly path: string;
  readonly #file: DurableJsonFile<Record<string, StoredServiceBackupState>>;

  constructor(rootDir: string) {
    this.rootDir = rootDir;
    this.#file = new DurableJsonFile<Record<string, StoredServiceBackupState>>({
      directory: rootDir,
      filename: BACKUPS_STATE_FILENAME,
      label: "backup state",
      version: 1,
      fields: ["services"],
      empty: () => Object.create(null) as Record<string, StoredServiceBackupState>,
      createError: (message) => new BackupValidationError(message),
      parse: (document, { path }) => parseBackupDocument(document, path),
      serialize: serializeBackupDocument,
    });
    this.path = this.#file.path;
  }

  /** Return all recorded services sorted by name. */
  async list(): Promise<ServiceBackupState[]> {
    const state = await this.#file.read();
    return sortedServices(state).map((service) => toPublicState(service, state[service]!));
  }

  /** Return one service's state, or null when nothing is recorded. */
  async get(service: string): Promise<ServiceBackupState | null> {
    const name = validateBackupServiceName(service);
    const state = await this.#file.read();
    const entry = Object.hasOwn(state, name) ? state[name] : undefined;
    return entry === undefined ? null : toPublicState(name, entry);
  }

  /** Record the last completed backup for a service, preserving lastRestore. */
  async recordBackup(
    service: string,
    input: unknown,
    options: { recordedByRunId?: string } = {},
  ): Promise<ServiceBackupState> {
    const name = validateBackupServiceName(service);
    const snapshot = normalizeBackupSnapshotInput(input, options);
    const state = await this.#file.update((current) =>
      setStoredSnapshot(current, name, "lastBackup", snapshot),
    );
    return toPublicState(name, state[name]!);
  }

  /** Record the last completed restore for a service, preserving lastBackup. */
  async recordRestore(
    service: string,
    input: unknown,
    options: { recordedByRunId?: string } = {},
  ): Promise<ServiceBackupState> {
    const name = validateBackupServiceName(service);
    const snapshot = normalizeBackupSnapshotInput(input, options);
    const state = await this.#file.update((current) =>
      setStoredSnapshot(current, name, "lastRestore", snapshot),
    );
    return toPublicState(name, state[name]!);
  }
}

interface StoredServiceBackupState {
  lastBackup: BackupSnapshot | null;
  lastRestore: BackupSnapshot | null;
}

function parseBackupDocument(
  document: Record<string, unknown>,
  path: string,
): Record<string, StoredServiceBackupState> {
  const services = requireRecord(document.services, `backup state ${path} services`);
  const state = Object.create(null) as Record<string, StoredServiceBackupState>;
  for (const [rawService, rawEntry] of Object.entries(services)) {
    let service: string;
    try {
      service = validateBackupServiceName(rawService);
    } catch (error) {
      throw new BackupValidationError(`invalid backup state ${path}: ${errorMessage(error)}`);
    }
    const entry = requireRecord(rawEntry, `backup state ${path} service ${service}`);
    rejectUnknownFields(
      entry,
      ["lastBackup", "lastRestore"],
      `backup state ${path} service ${service}`,
    );
    state[service] = {
      lastBackup: parseStoredSnapshot(
        entry.lastBackup,
        `backup state ${path} ${service} lastBackup`,
      ),
      lastRestore: parseStoredSnapshot(
        entry.lastRestore,
        `backup state ${path} ${service} lastRestore`,
      ),
    };
  }
  return state;
}

function serializeBackupDocument(
  state: Record<string, StoredServiceBackupState>,
): Record<string, unknown> {
  const services = Object.create(null) as Record<string, StoredServiceBackupState>;
  for (const service of sortedServices(state)) {
    const entry = state[service]!;
    services[service] = {
      lastBackup: entry.lastBackup,
      lastRestore: entry.lastRestore,
    };
  }
  return { services };
}

function setStoredSnapshot(
  state: Record<string, StoredServiceBackupState>,
  service: string,
  field: "lastBackup" | "lastRestore",
  snapshot: BackupSnapshot,
): Record<string, StoredServiceBackupState> {
  const current = Object.hasOwn(state, service) ? state[service] : undefined;
  const next: Record<string, StoredServiceBackupState> = Object.create(null) as Record<
    string,
    StoredServiceBackupState
  >;
  for (const existing of sortedServices(state)) {
    next[existing] = state[existing]!;
  }
  next[service] = {
    lastBackup: field === "lastBackup" ? snapshot : (current?.lastBackup ?? null),
    lastRestore: field === "lastRestore" ? snapshot : (current?.lastRestore ?? null),
  };
  return next;
}

function parseStoredSnapshot(value: unknown, label: string): BackupSnapshot | null {
  if (value === null) return null;
  if (!isRecord(value)) {
    throw new BackupValidationError(`${label} must be an object or null`);
  }
  try {
    return normalizeBackupSnapshotInput(value, { allowRecordedByRunId: true });
  } catch (error) {
    throw new BackupValidationError(`${label} is invalid: ${errorMessage(error)}`);
  }
}

function toPublicState(service: string, entry: StoredServiceBackupState): ServiceBackupState {
  return {
    service,
    lastBackup: entry.lastBackup === null ? null : cloneSnapshot(entry.lastBackup),
    lastRestore: entry.lastRestore === null ? null : cloneSnapshot(entry.lastRestore),
  };
}

function cloneSnapshot(snapshot: BackupSnapshot): BackupSnapshot {
  return {
    ...snapshot,
    metadata: snapshot.metadata.map((entry) => ({ ...entry })),
  };
}

function sortedServices(state: Record<string, unknown>): string[] {
  return Object.keys(state).sort(compareText);
}

function normalizeTimestamp(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new BackupValidationError(`${label} must be a non-empty ISO-8601 timestamp`);
  }
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) {
    throw new BackupValidationError(`${label} must be a valid ISO-8601 timestamp`);
  }
  return new Date(parsed).toISOString();
}

function normalizeOptionalText(value: unknown, label: string, maxLength: number): string {
  if (typeof value !== "string") {
    throw new BackupValidationError(`${label} must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed === "") {
    throw new BackupValidationError(`${label} must be a non-empty string`);
  }
  if (trimmed.length > maxLength) {
    throw new BackupValidationError(`${label} must be at most ${String(maxLength)} characters`);
  }
  if (hasControlCharacter(trimmed)) {
    throw new BackupValidationError(`${label} contains control characters`);
  }
  return trimmed;
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if ((code < 32 && code !== 9 && code !== 10 && code !== 13) || code === 127) return true;
  }
  return false;
}

function normalizeMetadata(value: unknown): BackupMetadataEntry[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new BackupValidationError("backup snapshot metadata must be an array");
  }
  if (value.length > MAX_METADATA_ENTRIES) {
    throw new BackupValidationError(
      `backup snapshot metadata must have at most ${String(MAX_METADATA_ENTRIES)} entries`,
    );
  }
  const entries = new Map<string, string>();
  for (const raw of value) {
    const record = requireRecord(raw, "backup snapshot metadata entry");
    rejectUnknownFields(record, ["name", "value"], "backup snapshot metadata entry");
    if (typeof record.name !== "string" || record.name.trim() === "") {
      throw new BackupValidationError("backup snapshot metadata name must be a non-empty string");
    }
    const name = record.name.trim();
    if (name.length > MAX_METADATA_NAME_CHARS) {
      throw new BackupValidationError(
        `backup snapshot metadata name must be at most ${String(MAX_METADATA_NAME_CHARS)} characters`,
      );
    }
    if (entries.has(name)) {
      throw new BackupValidationError(
        `duplicate backup snapshot metadata name ${JSON.stringify(name)}`,
      );
    }
    if (typeof record.value !== "string") {
      throw new BackupValidationError(
        `backup snapshot metadata ${JSON.stringify(name)} value must be a string`,
      );
    }
    if (record.value.length > MAX_METADATA_VALUE_CHARS) {
      throw new BackupValidationError(
        `backup snapshot metadata ${JSON.stringify(name)} value must be at most ${String(MAX_METADATA_VALUE_CHARS)} characters`,
      );
    }
    entries.set(name, record.value);
  }
  return [...entries.entries()]
    .sort(([a], [b]) => compareText(a, b))
    .map(([name, entryValue]) => ({ name, value: entryValue }));
}

function requireRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new BackupValidationError(`${label} must be a JSON object`);
  }
  return value;
}

function rejectUnknownFields(
  record: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
): void {
  for (const field of Object.keys(record)) {
    if (!allowed.includes(field)) {
      throw new BackupValidationError(`${label}: unknown field ${JSON.stringify(field)}`);
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
