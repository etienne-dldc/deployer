import { DurableJsonFile } from "./durable-json-file.ts";
import {
  assertJsonStateValue,
  decodeStateValue,
  encodeStateValue,
  RESERVED_STATE_NAMESPACES,
  StateValidationError,
  validateStateKey,
  validateStateNamespace,
  type StateValue,
} from "./validation.ts";

/** State file at the controller root for generic package namespaces. */
export const STATE_FILENAME = "state.json";

export { RESERVED_STATE_NAMESPACES, StateValidationError };
export type { StateValue };

/** One generic package state entry. */
export interface StateEntry {
  key: string;
  value: StateValue;
}

type StateNamespaceEntries = Record<string, StateValue>;
type StateNamespaces = Record<string, StateNamespaceEntries>;

/**
 * Durable generic package state under `<rootDir>/state.json`.
 *
 * Values are opaque JSON stored by namespace -> key. Namespaces isolate
 * different packages/features, reserved namespaces protect controller-owned
 * typed facades, and every write persists immediately through the shared
 * atomic JSON file helper.
 */
export class StateStore {
  readonly rootDir: string;
  readonly path: string;
  readonly #file: DurableJsonFile<StateNamespaces>;

  constructor(rootDir: string) {
    this.rootDir = rootDir;
    this.#file = new DurableJsonFile<StateNamespaces>({
      directory: rootDir,
      filename: STATE_FILENAME,
      label: "state",
      version: 1,
      fields: ["namespaces"],
      empty: () => Object.create(null) as StateNamespaces,
      createError: (message) => new StateValidationError(message),
      parse: (document, { path }) => parseNamespaces(document.namespaces, path),
      serialize: serializeNamespaces,
    });
    this.path = this.#file.path;
  }

  /** Read one value, or null when the namespace/key is absent. */
  async get(namespace: string, key: string): Promise<StateValue | null> {
    const validNamespace = validateStateNamespace(namespace);
    const validKey = validateStateKey(key);
    const namespaces = await this.#file.read();
    const entries = ownEntry(namespaces, validNamespace);
    if (entries === undefined || !Object.hasOwn(entries, validKey)) return null;
    return entries[validKey]!;
  }

  /** List a namespace's entries sorted by key. */
  async list(namespace: string): Promise<StateEntry[]> {
    const validNamespace = validateStateNamespace(namespace);
    const namespaces = await this.#file.read();
    const entries = ownEntry(namespaces, validNamespace);
    if (entries === undefined) return [];
    return Object.keys(entries)
      .sort(compareText)
      .map((key) => ({ key, value: entries[key]! }));
  }

  /** Persist one opaque JSON value immediately. */
  async set(namespace: string, key: string, value: unknown): Promise<void> {
    const validNamespace = validateStateNamespace(namespace);
    const validKey = validateStateKey(key);
    // Validate and detach the value before queuing so later caller mutations
    // cannot change what is written.
    const snapshot = decodeStateValue(encodeStateValue(value));
    await this.#file.update((namespaces) => {
      const current = ownEntry(namespaces, validNamespace);
      const entries = Object.create(null) as StateNamespaceEntries;
      if (current !== undefined) {
        for (const existingKey of Object.keys(current)) {
          entries[existingKey] = current[existingKey]!;
        }
      }
      entries[validKey] = snapshot;

      const next = Object.create(null) as StateNamespaces;
      for (const existingNamespace of Object.keys(namespaces)) {
        next[existingNamespace] = namespaces[existingNamespace]!;
      }
      next[validNamespace] = entries;
      return next;
    });
  }

  /** Delete one key; returns true when it existed. */
  async delete(namespace: string, key: string): Promise<boolean> {
    const validNamespace = validateStateNamespace(namespace);
    const validKey = validateStateKey(key);
    let deleted = false;
    await this.#file.update((namespaces) => {
      const current = ownEntry(namespaces, validNamespace);
      if (current === undefined || !Object.hasOwn(current, validKey)) return namespaces;
      deleted = true;

      const entries = Object.create(null) as StateNamespaceEntries;
      for (const existingKey of Object.keys(current)) {
        if (existingKey !== validKey) entries[existingKey] = current[existingKey]!;
      }
      const next = Object.create(null) as StateNamespaces;
      for (const existingNamespace of Object.keys(namespaces)) {
        if (existingNamespace !== validNamespace) {
          next[existingNamespace] = namespaces[existingNamespace]!;
        }
      }
      if (Object.keys(entries).length > 0) next[validNamespace] = entries;
      return next;
    });
    return deleted;
  }
}

function parseNamespaces(value: unknown, path: string): StateNamespaces {
  if (!isRecord(value)) {
    throw new StateValidationError(`state ${path} namespaces must be a JSON object`);
  }

  const namespaces = Object.create(null) as StateNamespaces;
  for (const [rawNamespace, rawEntries] of Object.entries(value)) {
    let namespace: string;
    try {
      namespace = validateStateNamespace(rawNamespace);
    } catch (error) {
      throw new StateValidationError(`invalid state ${path}: ${errorMessage(error)}`);
    }
    if (!isRecord(rawEntries)) {
      throw new StateValidationError(`state ${path} namespace ${namespace} must be a JSON object`);
    }

    const entries = Object.create(null) as StateNamespaceEntries;
    for (const [rawKey, rawValue] of Object.entries(rawEntries)) {
      let key: string;
      try {
        key = validateStateKey(rawKey);
      } catch (error) {
        throw new StateValidationError(`invalid state ${path}: ${errorMessage(error)}`);
      }
      try {
        assertJsonStateValue(rawValue);
      } catch (error) {
        throw new StateValidationError(
          `invalid state ${path} ${namespace}/${key}: ${errorMessage(error)}`,
        );
      }
      entries[key] = rawValue as StateValue;
    }
    namespaces[namespace] = entries;
  }
  return namespaces;
}

function serializeNamespaces(namespaces: StateNamespaces): Record<string, unknown> {
  const result = Object.create(null) as Record<string, StateNamespaceEntries>;
  for (const namespace of Object.keys(namespaces).sort(compareText)) {
    const entries = namespaces[namespace]!;
    const sorted = Object.create(null) as StateNamespaceEntries;
    for (const key of Object.keys(entries).sort(compareText)) {
      sorted[key] = entries[key]!;
    }
    result[namespace] = sorted;
  }
  return { namespaces: result };
}

function ownEntry<T>(record: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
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
