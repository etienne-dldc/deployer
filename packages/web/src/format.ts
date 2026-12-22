import type {
  PublicDeployResult,
  PublicDeployRunKind,
  PublicDeployRunStatus,
  PublicScheduledRun,
  PublicSecretGroup,
  PublicSecretStatus,
  PublicSecretVariable,
  PublicSecretsView,
  PublicServiceSummary,
} from "@dldc/deployer-api";

export function matchesQuery(
  query: string,
  ...fields: Array<string | number | boolean | null | undefined>
): boolean {
  const needle = query.trim().toLocaleLowerCase();
  if (needle === "") return true;
  return fields.some(
    (field) =>
      field !== undefined && field !== null && String(field).toLocaleLowerCase().includes(needle),
  );
}

export function pluralize(count: number, singular: string, plural = `${singular}s`): string {
  return `${String(count)} ${count === 1 ? singular : plural}`;
}

export function describeRedeployResult(result: PublicDeployResult): string {
  const commit = result.commit === null ? "no commit" : `commit ${result.commit.slice(0, 7)}`;
  return `Redeploy ${result.status === "success" ? "succeeded" : "failed"} — ${commit} (run ${result.runId}).`;
}

export function shortCommit(commit: string | null): string {
  return commit === null ? "—" : commit.slice(0, 7);
}

export function deployRunKindLabel(kind: PublicDeployRunKind): string {
  return kind === "apply" ? "Apply" : "Redeploy";
}

export function deployRunStatusLabel(status: PublicDeployRunStatus): string {
  switch (status) {
    case "running":
      return "Running";
    case "success":
      return "Success";
    case "failed":
      return "Failed";
  }
}

export function formatRunTimestamp(value: string | null): string {
  if (value === null) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "medium",
  }).format(date);
}

export function summarizeNextRun(nextRun: PublicScheduledRun): string {
  const parts: string[] = [];
  if (nextRun.reason !== undefined) parts.push(nextRun.reason);
  if (nextRun.declaredByRunId !== undefined) {
    parts.push(`declared by run ${nextRun.declaredByRunId.slice(0, 8)}`);
  }
  if (nextRun.declaredAt !== undefined) {
    parts.push(`declared ${formatRunTimestamp(nextRun.declaredAt)}`);
  }
  return parts.join(" · ");
}

export function secretStatusLabel(status: PublicSecretStatus): string {
  switch (status) {
    case "set":
      return "Set";
    case "default":
      return "Default";
    case "missing":
      return "Missing";
  }
}

export function secretTypeLabel(type: PublicSecretVariable["type"]): string {
  switch (type) {
    case "string":
      return "String";
    case "number":
      return "Number";
    case "boolean":
      return "Boolean";
    case "json":
      return "JSON";
  }
}

export function expectedValueHint(variable: PublicSecretVariable): string {
  switch (variable.type) {
    case "string":
      return variable.secret
        ? "Enter a string. The stored value will never be displayed."
        : "Enter a string value.";
    case "number":
      return "Enter a number, such as 42.";
    case "boolean":
      return "Enter true or false.";
    case "json":
      return "Enter valid JSON text.";
  }
}

export function filterServices(
  services: readonly PublicServiceSummary[],
  query: string,
): PublicServiceSummary[] {
  return services.filter((service) =>
    matchesQuery(
      query,
      service.name,
      service.image,
      service.replicas,
      service.toDelete ? "marked for deletion" : "active",
    ),
  );
}

export type SecretFilter = "all" | "defaults" | "missing";

function variableMatches(
  groupName: string,
  variable: PublicSecretVariable,
  query: string,
): boolean {
  return matchesQuery(
    query,
    groupName,
    variable.name,
    variable.description,
    secretTypeLabel(variable.type),
    secretStatusLabel(variable.status),
    variable.secret ? "secret hidden" : "value visible",
    variable.required ? "required" : "optional",
    variable.generate ? "generated" : undefined,
  );
}

function variableMatchesFilter(variable: PublicSecretVariable, filter: SecretFilter): boolean {
  if (filter === "all") return true;
  if (filter === "defaults") return variable.status === "default";
  return variable.status === "missing";
}

export function filterSecrets(
  view: PublicSecretsView,
  query: string,
  filter: SecretFilter = "all",
) {
  const needle = query.trim();
  if (needle === "" && filter === "all") {
    return { groups: view.groups, undeclared: view.undeclared };
  }

  const groups: PublicSecretGroup[] = [];
  for (const group of view.groups) {
    const groupMatches = needle !== "" && matchesQuery(needle, group.name);
    const variables = group.variables.filter(
      (variable) =>
        variableMatchesFilter(variable, filter) &&
        (groupMatches || needle === "" || variableMatches(group.name, variable, needle)),
    );
    if (variables.length > 0) {
      groups.push({ ...group, variables });
    }
  }

  const undeclared =
    needle === "" ? view.undeclared : view.undeclared.filter((name) => matchesQuery(needle, name));
  return { groups, undeclared };
}

export function summarizeSecrets(view: PublicSecretsView) {
  let variables = 0;
  let set = 0;
  let defaulted = 0;
  let missing = 0;

  for (const group of view.groups) {
    for (const variable of group.variables) {
      variables += 1;
      if (variable.status === "set") set += 1;
      else if (variable.status === "default") defaulted += 1;
      else missing += 1;
    }
  }

  return {
    groups: view.groups.length,
    variables,
    set,
    default: defaulted,
    missing,
    requiredMissing: view.missing.length,
    undeclared: view.undeclared.length,
  };
}

export function parseSecretKey(key: string): { group: string; name: string } | null {
  const separator = key.indexOf("/");
  if (separator <= 0 || separator === key.length - 1) return null;
  return { group: key.slice(0, separator), name: key.slice(separator + 1) };
}

export function backupFileName(): string {
  return "deployer-secrets-backup.json";
}
