/**
 * Shared validation and JSON codec rules for generic package state.
 *
 * Kept free of Node imports so both the controller and the runner harness can
 * validate namespace/key names and encode values before crossing the socket.
 */
export type StateValue =
  | string
  | number
  | boolean
  | null
  | StateValue[]
  | { [key: string]: StateValue };

/**
 * Namespaces reserved for controller-owned typed facades. Generic `ctx.state`
 * calls reject these so package state cannot collide with or corrupt their
 * storage. `backups` is included alongside the singular facade name.
 */
export const RESERVED_STATE_NAMESPACES: readonly string[] = ["backup", "backups", "schedule"];

/** Safe namespace/key identifiers; also prevents path traversal characters. */
const STATE_IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const MAX_STATE_IDENTIFIER_CHARS = 128;

/** Raised when generic state input or persisted state is invalid. */
export class StateValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StateValidationError";
  }
}

/** Validate a generic state namespace, rejecting reserved and unsafe names. */
export function validateStateNamespace(namespace: unknown): string {
  if (typeof namespace !== "string" || namespace.trim() === "") {
    throw new StateValidationError("state namespace must be a non-empty string");
  }
  if (namespace.length > MAX_STATE_IDENTIFIER_CHARS) {
    throw new StateValidationError(
      `state namespace must be at most ${String(MAX_STATE_IDENTIFIER_CHARS)} characters`,
    );
  }
  if (!STATE_IDENTIFIER_PATTERN.test(namespace)) {
    throw new StateValidationError(
      `invalid state namespace ${JSON.stringify(namespace)}; expected ${STATE_IDENTIFIER_PATTERN.source}`,
    );
  }
  if (RESERVED_STATE_NAMESPACES.includes(namespace)) {
    throw new StateValidationError(`state namespace ${JSON.stringify(namespace)} is reserved`);
  }
  return namespace;
}

/** Validate a generic state key. */
export function validateStateKey(key: unknown): string {
  if (typeof key !== "string" || key.trim() === "") {
    throw new StateValidationError("state key must be a non-empty string");
  }
  if (key.length > MAX_STATE_IDENTIFIER_CHARS) {
    throw new StateValidationError(
      `state key must be at most ${String(MAX_STATE_IDENTIFIER_CHARS)} characters`,
    );
  }
  if (!STATE_IDENTIFIER_PATTERN.test(key)) {
    throw new StateValidationError(
      `invalid state key ${JSON.stringify(key)}; expected ${STATE_IDENTIFIER_PATTERN.source}`,
    );
  }
  return key;
}

/** Validate that a value is a plain JSON value (no cycles, undefined or exotic objects). */
export function assertJsonStateValue(value: unknown, label = "state value"): void {
  validateJsonValue(value, label, new Set());
}

/** Encode an opaque package value as JSON text for the RPC boundary. */
export function encodeStateValue(value: unknown): string {
  assertJsonStateValue(value);
  const json = JSON.stringify(value);
  if (json === undefined) {
    throw new StateValidationError("state value must be JSON-serializable");
  }
  return json;
}

/** Decode JSON text from the RPC boundary and validate it as a JSON value. */
export function decodeStateValue(json: unknown): StateValue {
  if (typeof json !== "string") {
    throw new StateValidationError("state value must be JSON text");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new StateValidationError("state value is not valid JSON");
  }
  assertJsonStateValue(parsed);
  return parsed as StateValue;
}

function validateJsonValue(value: unknown, label: string, ancestors: Set<object>): void {
  if (value === null) return;

  switch (typeof value) {
    case "string":
    case "boolean":
      return;
    case "number":
      if (!Number.isFinite(value)) {
        throw new StateValidationError(`${label} must contain only finite JSON numbers`);
      }
      return;
    case "object":
      break;
    default:
      throw new StateValidationError(`${label} must be a JSON value`);
  }

  const object = value as object;
  if (ancestors.has(object)) {
    throw new StateValidationError(`${label} must not contain circular references`);
  }
  ancestors.add(object);
  try {
    if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index += 1) {
        validateJsonValue(value[index], `${label}[${String(index)}]`, ancestors);
      }
      return;
    }

    const prototype = Object.getPrototypeOf(value) as unknown;
    if (prototype !== Object.prototype && prototype !== null) {
      throw new StateValidationError(`${label} must be a plain JSON value`);
    }
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      validateJsonValue(entry, `${label}.${key}`, ancestors);
    }
  } finally {
    ancestors.delete(object);
  }
}
