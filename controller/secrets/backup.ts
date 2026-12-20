import {
  assertSafeGroupName,
  assertSafeVariableName,
  isPlainRecord,
  setRecordValue,
} from "./declarations.ts";
import { SecretValidationError } from "./errors.ts";
import { compareText, type SecretsView } from "./view.ts";

export const SECRETS_BACKUP_VERSION = 1 as const;

/**
 * Versioned secrets backup. `groups[group][NAME]` is the stored plaintext
 * value, including values that are no longer declared.
 */
export interface SecretsBackup {
  version: typeof SECRETS_BACKUP_VERSION;
  groups: Record<string, Record<string, string>>;
}

export interface SecretsRestoreResult {
  restored: { groups: number; variables: number };
  view: SecretsView;
}

export interface ParsedSecretsBackup {
  groups: Map<string, Map<string, string>>;
}

export function parseSecretsBackup(input: unknown): ParsedSecretsBackup {
  if (!isPlainRecord(input)) {
    throw new SecretValidationError("secrets backup must be a JSON object");
  }

  for (const field of Object.keys(input)) {
    if (field !== "version" && field !== "groups") {
      throw new SecretValidationError(`secrets backup: unknown field ${JSON.stringify(field)}`);
    }
  }

  if (input.version !== SECRETS_BACKUP_VERSION) {
    throw new SecretValidationError(
      `unsupported secrets backup version ${JSON.stringify(input.version)}; expected ${String(SECRETS_BACKUP_VERSION)}`,
    );
  }
  if (!isPlainRecord(input.groups)) {
    throw new SecretValidationError('secrets backup "groups" must be an object');
  }

  const groups = new Map<string, Map<string, string>>();

  for (const [group, rawVariables] of Object.entries(input.groups)) {
    assertSafeGroupName(group);
    if (!isPlainRecord(rawVariables)) {
      throw new SecretValidationError(`secrets backup group "${group}" must be an object`);
    }

    const variables = new Map<string, string>();
    for (const [name, value] of Object.entries(rawVariables)) {
      assertSafeVariableName(group, name);
      if (typeof value !== "string") {
        throw new SecretValidationError(`secret ${group}/${name}: value must be a string`);
      }
      if (/[\r\n\0]/.test(value)) {
        throw new SecretValidationError(
          `secret ${group}/${name}: value must not contain newlines, carriage returns or NUL bytes`,
        );
      }
      variables.set(name, value);
    }
    groups.set(group, variables);
  }

  return { groups };
}

export function buildSecretsBackup(
  stored: ReadonlyMap<string, ReadonlyMap<string, { value: string }>>,
): SecretsBackup {
  const groups: Record<string, Record<string, string>> = {};

  for (const group of [...stored.keys()].sort(compareText)) {
    const variables = stored.get(group)!;
    if (variables.size === 0) continue;

    const groupValues: Record<string, string> = {};
    for (const name of [...variables.keys()].sort(compareText)) {
      setRecordValue(groupValues, name, variables.get(name)!.value);
    }
    setRecordValue(groups, group, groupValues);
  }

  return { version: SECRETS_BACKUP_VERSION, groups };
}
