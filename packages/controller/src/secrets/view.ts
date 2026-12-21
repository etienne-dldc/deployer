import type { SecretType } from "@dldc/deployer-sdk";
import type { NormalizedSecretDeclaration } from "./declarations.ts";

export type SecretStatus = "set" | "default" | "missing";

export interface SecretVariableView {
  name: string;
  description?: string;
  type: SecretType;
  secret: boolean;
  required: boolean;
  generate: boolean;
  length?: number;
  status: SecretStatus;
  value?: string;
}

export interface SecretGroupView {
  name: string;
  variables: SecretVariableView[];
}

export interface SecretsView {
  groups: SecretGroupView[];
  missing: string[];
  undeclared: string[];
}

export interface SecretUndeclaredDeleteResult {
  group: string;
  name: string;
  deleted: boolean;
}

export function buildVariableView(
  name: string,
  declaration: NormalizedSecretDeclaration,
  storedValue: string | undefined,
): SecretVariableView {
  const hasStored = storedValue !== undefined && storedValue !== "";
  const resolved = hasStored ? storedValue : declaration.defaultValue;
  const status: SecretStatus = hasStored
    ? "set"
    : declaration.defaultValue !== undefined
      ? "default"
      : "missing";

  return {
    name,
    ...(declaration.description === undefined ? {} : { description: declaration.description }),
    type: declaration.type,
    secret: declaration.secret,
    required: declaration.required,
    generate: declaration.generate,
    ...(declaration.length === undefined ? {} : { length: declaration.length }),
    status,
    ...(!declaration.secret && resolved !== undefined && status !== "missing"
      ? { value: resolved }
      : {}),
  };
}

export function buildGroupView(
  name: string,
  declarations: Record<string, NormalizedSecretDeclaration>,
  storedValues: ReadonlyMap<string, { value: string }> | undefined,
): SecretGroupView {
  const variables = Object.keys(declarations)
    .sort(compareText)
    .map((variableName) =>
      buildVariableView(
        variableName,
        declarations[variableName]!,
        storedValues?.get(variableName)?.value,
      ),
    );

  return { name, variables };
}

export function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
