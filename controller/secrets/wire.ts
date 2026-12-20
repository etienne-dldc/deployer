import type { SecretDeclarations, SecretSnapshot } from "../../sdk/context.ts";
import type {
  SecretDeclarationEntry,
  SecretSnapshotWire,
  SecretValueEntry,
} from "../../sdk/graph.ts";
import { SecretValidationError } from "./errors.ts";
import { setRecordValue } from "./declarations.ts";
import { compareText } from "./view.ts";

/** Convert wire declaration entries to the public nested-record shape. */
export function declarationsFromWire(entries: SecretDeclarationEntry[]): SecretDeclarations {
  const declarations: SecretDeclarations = {};
  const seen = new Set<string>();

  for (const entry of entries) {
    const key = `${entry.group}/${entry.name}`;
    if (seen.has(key)) {
      throw new SecretValidationError(`duplicate secret declaration for ${key}`);
    }
    seen.add(key);

    let variables = Object.hasOwn(declarations, entry.group)
      ? declarations[entry.group]
      : undefined;
    if (variables === undefined) {
      variables = {};
      setRecordValue(declarations, entry.group, variables);
    }
    setRecordValue(variables, entry.name, entry.declaration);
  }

  return declarations;
}

/** Convert a public snapshot to the sorted wire shape used by the Graph. */
export function snapshotToWire(snapshot: SecretSnapshot): SecretSnapshotWire {
  const values: SecretValueEntry[] = [];
  for (const group of Object.keys(snapshot.values).sort(compareText)) {
    const variables = snapshot.values[group]!;
    for (const name of Object.keys(variables).sort(compareText)) {
      values.push({ group, name, value: variables[name]! });
    }
  }

  return {
    values,
    generated: [...snapshot.generated].sort(compareText),
    undeclared: [...snapshot.undeclared].sort(compareText),
  };
}
