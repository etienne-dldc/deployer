import { randomInt } from "node:crypto";
import type { SecretType } from "../../sdk/context.ts";
import { SecretValidationError } from "./errors.ts";

export const SECRET_TYPES: readonly SecretType[] = ["string", "number", "boolean", "json"];

/** Group names become `<group>.env` under the secrets directory. */
const GROUP_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

/** Variable names must be usable as POSIX environment variable names. */
const VARIABLE_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

const DECLARATION_FIELDS = new Set([
  "description",
  "type",
  "secret",
  "required",
  "length",
  "generate",
  "defaultValue",
]);

const GENERATOR_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

export interface NormalizedSecretDeclaration {
  description?: string;
  type: SecretType;
  secret: boolean;
  required: boolean;
  length?: number;
  generate: boolean;
  defaultValue?: string;
}

export type NormalizedSecretDeclarations = Record<
  string,
  Record<string, NormalizedSecretDeclaration>
>;

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Define an own property even for names such as `__proto__`. */
export function setRecordValue<T>(target: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

export function isSafeGroupName(name: string): boolean {
  return GROUP_NAME_PATTERN.test(name);
}

export function isSafeVariableName(name: string): boolean {
  return VARIABLE_NAME_PATTERN.test(name);
}

export function assertSafeGroupName(name: string): void {
  if (!isSafeGroupName(name)) {
    throw new SecretValidationError(
      `invalid secret group name ${JSON.stringify(name)}; expected ${GROUP_NAME_PATTERN.source}`,
    );
  }
}

export function assertSafeVariableName(group: string, name: string): void {
  if (!isSafeVariableName(name)) {
    throw new SecretValidationError(
      `invalid secret variable name ${JSON.stringify(name)} in group ${JSON.stringify(group)}; expected ${VARIABLE_NAME_PATTERN.source}`,
    );
  }
}

/** Validate and normalize the full declarations object. */
export function normalizeDeclarations(value: unknown): NormalizedSecretDeclarations {
  if (!isPlainRecord(value)) {
    throw new SecretValidationError("secret declarations must be an object");
  }

  const declarations: NormalizedSecretDeclarations = {};

  for (const [group, variables] of Object.entries(value)) {
    assertSafeGroupName(group);
    if (!isPlainRecord(variables)) {
      throw new SecretValidationError(`secret group ${JSON.stringify(group)} must be an object`);
    }

    const normalizedGroup: Record<string, NormalizedSecretDeclaration> = {};
    for (const [name, declaration] of Object.entries(variables)) {
      assertSafeVariableName(group, name);
      setRecordValue(normalizedGroup, name, normalizeDeclaration(declaration, `${group}/${name}`));
    }
    setRecordValue(declarations, group, normalizedGroup);
  }

  return declarations;
}

export function normalizeDeclaration(
  value: unknown,
  key = "secret declaration",
): NormalizedSecretDeclaration {
  if (!isPlainRecord(value)) {
    throw new SecretValidationError(`${key}: declaration must be an object`);
  }

  for (const field of Object.keys(value)) {
    if (!DECLARATION_FIELDS.has(field)) {
      throw new SecretValidationError(`${key}: unknown declaration field ${JSON.stringify(field)}`);
    }
  }

  const description = optionalString(value.description, key, "description");
  if (description !== undefined && /[\r\n\0]/.test(description)) {
    throw new SecretValidationError(
      `${key}: description must not contain newlines, carriage returns or NUL bytes`,
    );
  }

  const type = value.type === undefined ? "string" : value.type;
  if (typeof type !== "string" || !SECRET_TYPES.includes(type as SecretType)) {
    throw new SecretValidationError(
      `${key}: type must be one of ${SECRET_TYPES.join(", ")} (got ${JSON.stringify(value.type)})`,
    );
  }

  const secret = optionalBoolean(value.secret, key, "secret") ?? true;
  const required = optionalBoolean(value.required, key, "required") ?? true;
  const generate = optionalBoolean(value.generate, key, "generate") ?? false;

  const length = value.length;
  if (length !== undefined) {
    if (typeof length !== "number" || !Number.isInteger(length) || length < 1) {
      throw new SecretValidationError(`${key}: length must be a positive integer`);
    }
    if (type !== "string") {
      throw new SecretValidationError(`${key}: length is only supported for type "string"`);
    }
  }
  if (generate && type !== "string") {
    throw new SecretValidationError(`${key}: generate is only supported for type "string"`);
  }

  const normalized: NormalizedSecretDeclaration = {
    ...(description === undefined ? {} : { description }),
    type: type as SecretType,
    secret,
    required,
    ...(length === undefined ? {} : { length: length as number }),
    generate,
  };

  const rawDefault = value.defaultValue;
  if (rawDefault !== undefined) {
    if (typeof rawDefault !== "string") {
      throw new SecretValidationError(`${key}: defaultValue must be a string`);
    }
    if (secret) {
      throw new SecretValidationError(`${key}: defaultValue requires secret: false`);
    }
    normalized.defaultValue = validateSecretValue(normalized, rawDefault, `${key}: defaultValue`);
  }

  return normalized;
}

/** Validate a value against a declaration and return its canonical text form. */
export function normalizeSecretValue(
  declaration: NormalizedSecretDeclaration,
  value: string,
  key?: string,
): string {
  return validateSecretValue(declaration, value, key === undefined ? "value" : `${key}: value`);
}

function validateSecretValue(
  declaration: NormalizedSecretDeclaration,
  value: unknown,
  label: string,
): string {
  if (typeof value !== "string") {
    throw new SecretValidationError(`${label} must be a string`);
  }
  if (/[\r\n\0]/.test(value)) {
    throw new SecretValidationError(
      `${label} must not contain newlines, carriage returns or NUL bytes`,
    );
  }

  switch (declaration.type) {
    case "string":
      if (declaration.length !== undefined && value.length !== declaration.length) {
        throw new SecretValidationError(
          `${label} must be exactly ${String(declaration.length)} characters (got ${String(value.length)})`,
        );
      }
      return value;

    case "number":
      if (value.trim() === "" || !Number.isFinite(Number(value))) {
        throw new SecretValidationError(`${label} must be a number`);
      }
      return value;

    case "boolean": {
      const normalized = value.trim().toLowerCase();
      if (normalized === "true" || normalized === "on" || normalized === "1") return "true";
      if (normalized === "false" || normalized === "off" || normalized === "0") return "false";
      throw new SecretValidationError(`${label} must be a boolean (true, false, on, off, 1 or 0)`);
    }

    case "json":
      try {
        JSON.parse(value);
      } catch {
        throw new SecretValidationError(`${label} must be valid JSON`);
      }
      return value;
  }
}

/** Generate a fresh random alphanumeric secret of the requested length. */
export function generateSecretValue(length = 32): string {
  let value = "";
  for (let index = 0; index < length; index += 1) {
    value += GENERATOR_ALPHABET[randomInt(GENERATOR_ALPHABET.length)];
  }
  return value;
}

function optionalString(value: unknown, key: string, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new SecretValidationError(`${key}: ${field} must be a string`);
  }
  return value;
}

function optionalBoolean(value: unknown, key: string, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new SecretValidationError(`${key}: ${field} must be a boolean`);
  }
  return value;
}
