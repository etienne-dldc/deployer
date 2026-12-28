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
  PublicVolumeEntryType,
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

const BYTE_UNITS = ["KiB", "MiB", "GiB", "TiB"] as const;

/** Format a byte count using binary units (KiB through TiB). */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${String(Math.round(bytes))} B`;

  let value = bytes / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < BYTE_UNITS.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }

  const decimals = value >= 100 ? 0 : value >= 10 ? 1 : 2;
  const formatted = Number(value.toFixed(decimals));
  return `${String(formatted)} ${BYTE_UNITS[unitIndex]}`;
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

export function formatRunClockTime(value: string | null): string {
  if (value === null) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(undefined, { timeStyle: "short" }).format(date);
}

/** Exact local timestamp including the time zone, suitable for hover/focus details. */
export function formatRunExactTimestamp(value: string | null): string {
  if (value === null) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "long",
  }).format(date);
}

/** Human-readable relative time for a run timestamp. */
export function formatRunRelativeTime(value: string | null, now: Date = new Date()): string {
  if (value === null) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;

  const deltaMs = date.getTime() - now.getTime();
  const isFuture = deltaMs > 0;
  const totalSeconds = Math.floor(Math.abs(deltaMs) / 1_000);
  if (totalSeconds < 60) {
    return isFuture ? "in less than a minute" : "just now";
  }

  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) {
    const text = pluralize(totalMinutes, "minute");
    return isFuture ? `in ${text}` : `${text} ago`;
  }

  const totalHours = Math.floor(totalMinutes / 60);
  if (totalHours < 24) {
    const text = pluralize(totalHours, "hour");
    return isFuture ? `in ${text}` : `${text} ago`;
  }

  const totalDays = Math.floor(totalHours / 24);
  if (totalDays < 30) {
    const text = pluralize(totalDays, "day");
    return isFuture ? `in ${text}` : `${text} ago`;
  }
  if (totalDays < 365) {
    const months = Math.floor(totalDays / 30);
    const text = pluralize(months, "month");
    return isFuture ? `in ${text}` : `${text} ago`;
  }

  const years = Math.floor(totalDays / 365);
  const text = pluralize(years, "year");
  return isFuture ? `in ${text}` : `${text} ago`;
}

function localDayNumber(date: Date): number {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
}

/** Stable local-date key used to group runs by their start day. */
export function runDayKey(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return `${String(date.getFullYear())}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(
    date.getDate(),
  ).padStart(2, "0")}`;
}

/** Local-day heading for a run: Today, Yesterday, or the formatted date. */
export function formatRunDayLabel(value: string, now: Date = new Date()): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const dayDelta = Math.round((localDayNumber(now) - localDayNumber(date)) / 86_400_000);
  if (dayDelta === 0) return "Today";
  if (dayDelta === 1) return "Yesterday";
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(date);
}

/** Compact duration for a finished run; null while running or for invalid dates. */
export function formatRunDuration(startedAt: string, finishedAt: string | null): string | null {
  if (finishedAt === null) return null;
  const start = new Date(startedAt).getTime();
  const end = new Date(finishedAt).getTime();
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  const elapsed = end - start;
  if (elapsed < 1_000) return `${String(elapsed)}ms`;
  const totalSeconds = Math.round(elapsed / 1_000);
  if (totalSeconds < 60) return `${String(Number((elapsed / 1_000).toFixed(1)))}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60)
    return seconds === 0 ? `${String(minutes)}m` : `${String(minutes)}m ${String(seconds)}s`;
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return remainingMinutes === 0
    ? `${String(hours)}h`
    : `${String(hours)}h ${String(remainingMinutes)}m`;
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

export function volumeEntryTypeLabel(type: PublicVolumeEntryType): string {
  switch (type) {
    case "file":
      return "File";
    case "directory":
      return "Dir";
    case "symlink":
      return "Symlink";
    case "other":
      return "Other";
  }
}

export function volumeSafetyNote(volume: { inUse: boolean; usedBy: readonly string[] }): string {
  if (!volume.inUse) {
    return "This volume is unused: no container or service currently references it. Deleting it still permanently erases all data inside.";
  }
  const references =
    volume.usedBy.length === 0 ? "a container or service" : volume.usedBy.join(", ");
  return `This volume is in use by ${references}. Delete is disabled while it is referenced.`;
}

export function volumeInspectionLimitNote(): string {
  return "Inspection stopped at the safety limit (100 top-level entries, 10,000 scanned entries or 32 levels deep). Reported sizes are partial.";
}
