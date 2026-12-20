import type { SecretType } from "../../sdk/context.ts";
import type { NormalizedSecretDeclaration } from "./declarations.ts";
import { isSafeVariableName, SECRET_TYPES } from "./declarations.ts";

/** env-manager-compatible metadata stored as comments above a variable. */
export interface EnvMetadata {
  description?: string;
  type?: SecretType;
  secret?: boolean;
  required?: boolean;
  length?: number;
  generate?: boolean;
}

export interface EnvVariable {
  name: string;
  value: string;
  metadata: EnvMetadata;
}

/**
 * Parse a `<group>.env` file.
 *
 * Blank and comment lines are ignored except for the metadata comments that
 * belong to the following variable. Values are split on the first `=` so a
 * value containing `=` round-trips intact.
 */
export function parseEnvFile(content: string): EnvVariable[] {
  const variables: EnvVariable[] = [];
  let metadata: EnvMetadata = {};

  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === "") {
      metadata = {};
      continue;
    }
    if (trimmed.startsWith("#")) {
      parseMetadataLine(trimmed, metadata);
      continue;
    }

    const separator = line.indexOf("=");
    if (separator <= 0) {
      metadata = {};
      continue;
    }

    const name = line.slice(0, separator).trim();
    const value = line.slice(separator + 1);
    if (isSafeVariableName(name)) {
      variables.push({ name, value, metadata: { ...metadata } });
    }
    metadata = {};
  }

  return variables;
}

/** Serialize variables in env-manager's comment + `NAME=value` format. */
export function serializeEnvFile(variables: EnvVariable[]): string {
  const lines: string[] = [];

  variables.forEach((variable, index) => {
    const { name, value, metadata } = variable;

    if (metadata.description) {
      lines.push(`# @description ${metadata.description}`);
    }
    if (metadata.type) {
      lines.push(`# @type ${metadata.type}`);
    }
    if (metadata.secret === true) {
      lines.push("# @secret");
    }
    if (metadata.required === true) {
      lines.push("# @required");
    }
    if (metadata.length !== undefined) {
      lines.push(`# @length ${String(metadata.length)}`);
    }
    if (metadata.generate === true) {
      lines.push("# @generate");
    }

    lines.push(`${name}=${value}`);
    if (index !== variables.length - 1) lines.push("");
  });

  if (lines.length > 0) lines.push("");
  return lines.join("\n");
}

export function metadataForDeclaration(declaration: NormalizedSecretDeclaration): EnvMetadata {
  return {
    ...(declaration.description === undefined ? {} : { description: declaration.description }),
    type: declaration.type,
    secret: declaration.secret,
    required: declaration.required,
    ...(declaration.length === undefined ? {} : { length: declaration.length }),
    generate: declaration.generate,
  };
}

function parseMetadataLine(line: string, metadata: EnvMetadata): void {
  if (line.startsWith("# @description ")) {
    metadata.description = line.slice("# @description ".length).trim();
    return;
  }
  if (line.startsWith("# @type ")) {
    const type = line.slice("# @type ".length).trim();
    if (SECRET_TYPES.includes(type as SecretType)) {
      metadata.type = type as SecretType;
    }
    return;
  }
  if (line.startsWith("# @length ")) {
    const raw = line.slice("# @length ".length).trim();
    if (/^\d+$/.test(raw)) {
      metadata.length = Number(raw);
    }
    return;
  }

  const flag = /^# @(secret|required|generate)(?:\s+(true|false))?$/i.exec(line);
  if (!flag) return;

  const value = flag[2] === undefined ? true : flag[2].toLowerCase() === "true";
  const key = flag[1]?.toLowerCase();
  if (key === "secret") metadata.secret = value;
  else if (key === "required") metadata.required = value;
  else if (key === "generate") metadata.generate = value;
}
