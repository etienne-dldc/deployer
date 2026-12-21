import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  SecretDeclaration,
  SecretDeclarations,
  SecretSnapshot,
  SecretValues,
} from "@dldc/deployer-sdk";
import {
  assertSafeGroupName,
  assertSafeVariableName,
  generateSecretValue,
  isPlainRecord,
  isSafeGroupName,
  normalizeDeclarations,
  normalizeSecretValue,
  setRecordValue,
  type NormalizedSecretDeclaration,
  type NormalizedSecretDeclarations,
} from "./declarations.ts";
import {
  metadataForDeclaration,
  parseEnvFile,
  serializeEnvFile,
  type EnvVariable,
} from "./env-file.ts";
import {
  buildSecretsBackup,
  parseSecretsBackup,
  type SecretsBackup,
  type SecretsRestoreResult,
} from "./backup.ts";
import { SecretNotFoundError, SecretValidationError } from "./errors.ts";
import {
  buildGroupView,
  buildVariableView,
  compareText,
  type SecretGroupView,
  type SecretUndeclaredDeleteResult,
  type SecretVariableView,
  type SecretsView,
} from "./view.ts";

const DECLARATIONS_FILE = "declarations.json";

export interface MissingSecret {
  key: string;
  description?: string;
}

/**
 * The controller-side secrets store.
 *
 * Every operation loads the declarations and env files from disk while holding
 * one mutex, so a restart sees the same state and an API write cannot tear a
 * file an apply is reading. Atomic temp-file + rename writes keep permissions
 * at 0700 / 0600.
 */
export class SecretsStore {
  readonly directory: string;
  #tail: Promise<unknown> = Promise.resolve();

  constructor(directory: string) {
    this.directory = directory;
  }

  /** Validate declarations, persist them, resolve values, and return the snapshot. */
  ensure(declarations: SecretDeclarations): Promise<SecretSnapshot> {
    return this.#exclusive(() => this.#ensure(declarations));
  }

  /** Public GET view: declarations + status, missing and undeclared lists. */
  view(): Promise<SecretsView> {
    return this.#exclusive(() => this.#view());
  }

  /** Export every stored value, including values no longer declared. */
  backup(): Promise<SecretsBackup> {
    return this.#exclusive(() => this.#backup());
  }

  /**
   * Merge a versioned backup into the store. Matching values are overwritten;
   * stored values not present in the backup are preserved.
   */
  restore(input: unknown): Promise<SecretsRestoreResult> {
    return this.#exclusive(() => this.#restore(input));
  }

  setValue(group: string, name: string, value: string): Promise<SecretVariableView> {
    return this.#exclusive(() => this.#setValue(group, name, value));
  }

  deleteValue(group: string, name: string): Promise<SecretVariableView> {
    return this.#exclusive(() => this.#deleteValue(group, name));
  }

  /** Permanently delete one stored value that is no longer declared. */
  deleteUndeclaredValue(group: string, name: string): Promise<SecretUndeclaredDeleteResult> {
    return this.#exclusive(() => this.#deleteUndeclaredValue(group, name));
  }

  generateValue(group: string, name: string): Promise<SecretVariableView> {
    return this.#exclusive(() => this.#generateValue(group, name));
  }

  setGroup(group: string, values: Record<string, string>): Promise<SecretGroupView> {
    return this.#exclusive(() => this.#setGroup(group, values));
  }

  #exclusive<T>(task: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(task, task);
    this.#tail = result.catch(() => undefined);
    return result;
  }

  async #ensure(input: SecretDeclarations): Promise<SecretSnapshot> {
    const declarations = normalizeDeclarations(input);
    await this.#writeDeclarations(declarations);

    const stored = await this.#readStoredValues();
    const values: SecretValues = {};
    const generated: string[] = [];
    const missing: MissingSecret[] = [];
    const valueErrors: string[] = [];

    for (const group of Object.keys(declarations).sort(compareText)) {
      const groupDeclarations = declarations[group]!;
      const groupValues = new Map(stored.get(group) ?? []);
      const resolvedGroup: Record<string, string> = {};
      let hasResolved = false;

      for (const name of Object.keys(groupDeclarations).sort(compareText)) {
        const declaration = groupDeclarations[name]!;
        const key = `${group}/${name}`;
        const existing = groupValues.get(name);
        const storedValue = existing?.value;

        if (storedValue !== undefined && storedValue !== "") {
          try {
            const normalized = normalizeSecretValue(declaration, storedValue, key);
            groupValues.set(name, { ...existing!, value: normalized });
            setRecordValue(resolvedGroup, name, normalized);
            hasResolved = true;
          } catch (error) {
            if (error instanceof SecretValidationError) valueErrors.push(error.message);
            else throw error;
          }
          continue;
        }

        if (existing !== undefined) groupValues.delete(name);

        if (declaration.defaultValue !== undefined) {
          setRecordValue(resolvedGroup, name, declaration.defaultValue);
          hasResolved = true;
          continue;
        }

        if (declaration.generate) {
          const random = generateSecretValue(declaration.length ?? 32);
          const normalized = normalizeSecretValue(declaration, random, key);
          groupValues.set(name, {
            name,
            value: normalized,
            metadata: metadataForDeclaration(declaration),
          });
          setRecordValue(resolvedGroup, name, normalized);
          hasResolved = true;
          generated.push(key);
          continue;
        }

        if (declaration.required) {
          missing.push({
            key,
            ...(declaration.description === undefined
              ? {}
              : { description: declaration.description }),
          });
        }
      }

      if (hasResolved) setRecordValue(values, group, resolvedGroup);
      await this.#writeGroupFile(group, buildEnvVariables(groupDeclarations, groupValues));
    }

    const undeclared = collectUndeclared(declarations, stored);
    if (valueErrors.length > 0) throw new SecretValidationError(valueErrors.join("\n"));
    if (missing.length > 0) throw missingSecretsError(missing);

    return {
      values,
      generated: generated.sort(compareText),
      undeclared,
    };
  }

  async #backup(): Promise<SecretsBackup> {
    return buildSecretsBackup(await this.#readStoredValues());
  }

  async #restore(input: unknown): Promise<SecretsRestoreResult> {
    // Validate the entire payload and every declared value before writing any
    // group file, so a malformed backup never leaves a partial restore.
    const parsed = parseSecretsBackup(input);
    const declarations = await this.#readDeclarations();
    const normalizedBackup = new Map<string, Map<string, string>>();

    for (const [group, variables] of parsed.groups) {
      const groupDeclarations = Object.hasOwn(declarations, group)
        ? declarations[group]
        : undefined;
      const normalizedVariables = new Map<string, string>();

      for (const [name, value] of variables) {
        const declaration =
          groupDeclarations !== undefined && Object.hasOwn(groupDeclarations, name)
            ? groupDeclarations[name]
            : undefined;
        normalizedVariables.set(
          name,
          declaration === undefined
            ? value
            : normalizeSecretValue(declaration, value, `${group}/${name}`),
        );
      }
      normalizedBackup.set(group, normalizedVariables);
    }

    let restoredGroups = 0;
    let restoredVariables = 0;

    for (const [group, incoming] of normalizedBackup) {
      if (incoming.size === 0) continue;
      const groupDeclarations = Object.hasOwn(declarations, group)
        ? declarations[group]!
        : ({} as NormalizedSecretDeclarations[string]);
      const groupValues = await this.#readGroupValues(group);

      for (const [name, value] of incoming) {
        const declaration = Object.hasOwn(groupDeclarations, name)
          ? groupDeclarations[name]
          : undefined;
        const existing = groupValues.get(name);
        groupValues.set(name, {
          name,
          value,
          metadata:
            declaration === undefined
              ? (existing?.metadata ?? {})
              : metadataForDeclaration(declaration),
        });
      }

      await this.#writeGroupFile(group, buildEnvVariables(groupDeclarations, groupValues));
      restoredGroups += 1;
      restoredVariables += incoming.size;
    }

    return {
      restored: { groups: restoredGroups, variables: restoredVariables },
      view: await this.#view(),
    };
  }

  async #view(): Promise<SecretsView> {
    const declarations = await this.#readDeclarations();
    const stored = await this.#readStoredValues();
    const groups: SecretGroupView[] = [];
    const missing: string[] = [];

    for (const group of Object.keys(declarations).sort(compareText)) {
      const groupView = buildGroupView(group, declarations[group]!, stored.get(group));
      groups.push(groupView);
      for (const variable of groupView.variables) {
        if (variable.required && variable.status === "missing") {
          missing.push(`${group}/${variable.name}`);
        }
      }
    }

    return {
      groups,
      missing: missing.sort(compareText),
      undeclared: collectUndeclared(declarations, stored),
    };
  }

  async #setValue(group: string, name: string, value: string): Promise<SecretVariableView> {
    const declarations = await this.#readDeclarations();
    const { groupDeclarations, declaration } = findDeclaration(declarations, group, name);
    const normalized = normalizeSecretValue(declaration, value, `${group}/${name}`);
    const groupValues = await this.#readGroupValues(group);
    groupValues.set(name, {
      name,
      value: normalized,
      metadata: metadataForDeclaration(declaration),
    });
    await this.#writeGroupFile(group, buildEnvVariables(groupDeclarations, groupValues));
    return buildVariableView(name, declaration, normalized);
  }

  async #deleteValue(group: string, name: string): Promise<SecretVariableView> {
    const declarations = await this.#readDeclarations();
    const { groupDeclarations, declaration } = findDeclaration(declarations, group, name);
    const groupValues = await this.#readGroupValues(group);
    groupValues.delete(name);
    await this.#writeGroupFile(group, buildEnvVariables(groupDeclarations, groupValues));
    return buildVariableView(name, declaration, undefined);
  }

  async #deleteUndeclaredValue(group: string, name: string): Promise<SecretUndeclaredDeleteResult> {
    assertSafeGroupName(group);
    assertSafeVariableName(group, name);
    const declarations = await this.#readDeclarations();
    const groupDeclarations = Object.hasOwn(declarations, group) ? declarations[group] : undefined;
    if (groupDeclarations !== undefined && Object.hasOwn(groupDeclarations, name)) {
      throw new SecretValidationError(
        `secret "${group}/${name}" is declared; clear its stored value instead`,
      );
    }
    const groupValues = await this.#readGroupValues(group);
    if (!groupValues.has(name)) {
      throw new SecretNotFoundError(`stored secret value "${group}/${name}" not found`);
    }
    groupValues.delete(name);
    await this.#writeGroupFile(group, buildEnvVariables(groupDeclarations ?? {}, groupValues));
    return { group, name, deleted: true };
  }

  async #generateValue(group: string, name: string): Promise<SecretVariableView> {
    const declarations = await this.#readDeclarations();
    const { groupDeclarations, declaration } = findDeclaration(declarations, group, name);
    if (!declaration.generate) {
      throw new SecretValidationError(
        `secret "${group}/${name}" is not declared with generate: true`,
      );
    }

    const generated = generateSecretValue(declaration.length ?? 32);
    const normalized = normalizeSecretValue(declaration, generated, `${group}/${name}`);
    const groupValues = await this.#readGroupValues(group);
    groupValues.set(name, {
      name,
      value: normalized,
      metadata: metadataForDeclaration(declaration),
    });
    await this.#writeGroupFile(group, buildEnvVariables(groupDeclarations, groupValues));
    return buildVariableView(name, declaration, normalized);
  }

  async #setGroup(group: string, values: Record<string, string>): Promise<SecretGroupView> {
    const declarations = await this.#readDeclarations();
    const groupDeclarations = Object.hasOwn(declarations, group) ? declarations[group] : undefined;
    if (groupDeclarations === undefined) {
      throw new SecretNotFoundError(`secret group "${group}" is not declared`);
    }
    if (!isPlainRecord(values)) {
      throw new SecretValidationError("values must be an object");
    }

    const normalizedValues = new Map<string, string>();
    for (const [name, value] of Object.entries(values)) {
      if (!Object.hasOwn(groupDeclarations, name)) {
        throw new SecretNotFoundError(`secret "${group}/${name}" is not declared`);
      }
      const declaration = groupDeclarations[name]!;
      if (typeof value !== "string") {
        throw new SecretValidationError(`secret ${group}/${name}: value must be a string`);
      }
      normalizedValues.set(name, normalizeSecretValue(declaration, value, `${group}/${name}`));
    }

    const groupValues = await this.#readGroupValues(group);
    for (const [name, value] of normalizedValues) {
      const declaration = groupDeclarations[name]!;
      groupValues.set(name, {
        name,
        value,
        metadata: metadataForDeclaration(declaration),
      });
    }
    await this.#writeGroupFile(group, buildEnvVariables(groupDeclarations, groupValues));
    return buildGroupView(group, groupDeclarations, groupValues);
  }

  async #readDeclarations(): Promise<NormalizedSecretDeclarations> {
    let content: string;
    try {
      content = await readFile(join(this.directory, DECLARATIONS_FILE), "utf8");
    } catch (error) {
      if (isNotFound(error)) return {};
      throw error;
    }
    if (content.trim() === "") return {};

    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch {
      throw new SecretValidationError("secrets declarations.json is not valid JSON");
    }

    try {
      return normalizeDeclarations(parsed);
    } catch (error) {
      if (error instanceof SecretValidationError) {
        throw new SecretValidationError(`invalid declarations.json: ${error.message}`);
      }
      throw error;
    }
  }

  async #writeDeclarations(declarations: NormalizedSecretDeclarations): Promise<void> {
    const ordered: SecretDeclarations = {};

    for (const group of Object.keys(declarations).sort(compareText)) {
      const variables: Record<string, SecretDeclaration> = {};
      const groupDeclarations = declarations[group]!;
      for (const name of Object.keys(groupDeclarations).sort(compareText)) {
        const declaration = groupDeclarations[name]!;
        setRecordValue(variables, name, declarationForDisk(declaration));
      }
      setRecordValue(ordered, group, variables);
    }

    await this.#writeAtomic(DECLARATIONS_FILE, `${JSON.stringify(ordered, null, 2)}\n`);
  }

  async #readStoredValues(): Promise<Map<string, Map<string, EnvVariable>>> {
    const stored = new Map<string, Map<string, EnvVariable>>();
    let entries;
    try {
      entries = await readdir(this.directory, { withFileTypes: true });
    } catch (error) {
      if (isNotFound(error)) return stored;
      throw error;
    }

    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".env")) continue;
      const group = entry.name.slice(0, -".env".length);
      if (!isSafeGroupName(group)) continue;

      const content = await readFile(join(this.directory, entry.name), "utf8");
      const groupValues = new Map<string, EnvVariable>();
      for (const variable of parseEnvFile(content)) {
        groupValues.set(variable.name, variable);
      }
      stored.set(group, groupValues);
    }

    return stored;
  }

  async #readGroupValues(group: string): Promise<Map<string, EnvVariable>> {
    let content: string;
    try {
      content = await readFile(join(this.directory, `${group}.env`), "utf8");
    } catch (error) {
      if (isNotFound(error)) return new Map();
      throw error;
    }

    const groupValues = new Map<string, EnvVariable>();
    for (const variable of parseEnvFile(content)) {
      groupValues.set(variable.name, variable);
    }
    return groupValues;
  }

  async #writeGroupFile(group: string, variables: EnvVariable[]): Promise<void> {
    const ordered = [...variables].sort((a, b) => compareText(a.name, b.name));
    await this.#writeAtomic(`${group}.env`, serializeEnvFile(ordered));
  }

  async #writeAtomic(name: string, content: string): Promise<void> {
    await this.#ensureDirectory();
    const target = join(this.directory, name);
    const temp = join(this.directory, `.${name}.${randomUUID()}.tmp`);

    try {
      await writeFile(temp, content, { mode: 0o600 });
      await chmod(temp, 0o600);
      await rename(temp, target);
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  async #ensureDirectory(): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await chmod(this.directory, 0o700);
  }
}

function findDeclaration(
  declarations: NormalizedSecretDeclarations,
  group: string,
  name: string,
): {
  groupDeclarations: Record<string, NormalizedSecretDeclaration>;
  declaration: NormalizedSecretDeclaration;
} {
  const groupDeclarations = Object.hasOwn(declarations, group) ? declarations[group] : undefined;
  if (groupDeclarations === undefined) {
    throw new SecretNotFoundError(`secret group "${group}" is not declared`);
  }
  if (!Object.hasOwn(groupDeclarations, name)) {
    throw new SecretNotFoundError(`secret "${group}/${name}" is not declared`);
  }
  return { groupDeclarations, declaration: groupDeclarations[name]! };
}

function declarationForDisk(declaration: NormalizedSecretDeclaration): SecretDeclaration {
  return {
    ...(declaration.description === undefined ? {} : { description: declaration.description }),
    type: declaration.type,
    secret: declaration.secret,
    required: declaration.required,
    ...(declaration.length === undefined ? {} : { length: declaration.length }),
    generate: declaration.generate,
    ...(declaration.defaultValue === undefined ? {} : { defaultValue: declaration.defaultValue }),
  };
}

function buildEnvVariables(
  groupDeclarations: Record<string, NormalizedSecretDeclaration>,
  groupValues: Map<string, EnvVariable>,
): EnvVariable[] {
  const variables: EnvVariable[] = [];

  for (const [name, entry] of groupValues) {
    const declaration = Object.hasOwn(groupDeclarations, name)
      ? groupDeclarations[name]
      : undefined;
    if (declaration === undefined) {
      variables.push(entry);
      continue;
    }
    variables.push({
      name,
      value: entry.value,
      metadata: metadataForDeclaration(declaration),
    });
  }

  return variables;
}

function collectUndeclared(
  declarations: NormalizedSecretDeclarations,
  stored: Map<string, Map<string, EnvVariable>>,
): string[] {
  const undeclared: string[] = [];

  for (const [group, groupValues] of stored) {
    const groupDeclarations = Object.hasOwn(declarations, group) ? declarations[group] : undefined;
    for (const name of groupValues.keys()) {
      if (groupDeclarations === undefined || !Object.hasOwn(groupDeclarations, name)) {
        undeclared.push(`${group}/${name}`);
      }
    }
  }

  return undeclared.sort(compareText);
}

function missingSecretsError(missing: MissingSecret[]): Error {
  const sorted = [...missing].sort((a, b) => compareText(a.key, b.key));
  const lines = [`missing required secrets (${String(sorted.length)}):`];
  for (const item of sorted) {
    lines.push(`  ${item.key}${item.description === undefined ? "" : `   ${item.description}`}`);
  }
  lines.push("Set them with: PUT /api/secrets/<group>/<NAME>");
  return new SecretValidationError(lines.join("\n"));
}

function isNotFound(error: unknown): boolean {
  return (
    typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT"
  );
}
