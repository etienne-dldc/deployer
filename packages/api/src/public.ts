import type { MutationResult, QueryResult } from "@dldc/ts-api/transports/web/types";

/**
 * The public management API schema, served by the controller through the
 * ts-api standard transport under `/api/graph` (discovery at `GET /api/graph`;
 * endpoint calls at `/api/graph/*` with web-transport semantics).
 *
 * Keep this file self-contained and declarations-only apart from the type-only
 * web transport markers (like `graph.ts`): ts-api parses its TypeScript source
 * at runtime and does not resolve value imports.
 */
export type PublicSecretType = "string" | "number" | "boolean" | "json";

export type PublicSecretStatus = "set" | "default" | "missing";

export interface PublicServiceSummary {
  name: string;
  image: string;
  replicas: number;
  toDelete: boolean;
}

export interface PublicServiceRemoveResult {
  name: string;
  deleted: boolean;
}

export type PublicDeployStatus = "success" | "failed";

export interface PublicDeployResult {
  runId: string;
  commit: string | null;
  status: PublicDeployStatus;
  logs: string;
}

export interface PublicDeployStartResult {
  runId: string;
}

export type PublicDeployRunKind = "apply" | "redeploy";

export type PublicDeployRunStatus = "running" | "success" | "failed";

export interface PublicScheduledRun {
  at: string;
  reason?: string;
  declaredByRunId?: string;
  declaredAt?: string;
}

export interface PublicDeployRunSummary {
  runId: string;
  kind: PublicDeployRunKind;
  status: PublicDeployRunStatus;
  commit: string | null;
  startedAt: string;
  finishedAt: string | null;
  /** Next run declared by this run when it finished, if any. */
  nextRun: PublicScheduledRun | null;
}

export interface PublicDeployRun {
  runId: string;
  kind: PublicDeployRunKind;
  status: PublicDeployRunStatus;
  commit: string | null;
  startedAt: string;
  finishedAt: string | null;
  nextRun: PublicScheduledRun | null;
  logs: string;
}

export interface PublicBackupMetadataEntry {
  name: string;
  value: string;
}

export interface PublicBackupSnapshotInput {
  at?: string;
  label?: string;
  reference?: string;
  metadata?: PublicBackupMetadataEntry[];
}

export interface PublicBackupSnapshot {
  at: string;
  label?: string;
  reference?: string;
  metadata: PublicBackupMetadataEntry[];
  recordedByRunId?: string;
}

export interface PublicServiceBackupState {
  service: string;
  lastBackup: PublicBackupSnapshot | null;
  lastRestore: PublicBackupSnapshot | null;
}

export interface PublicScheduleState {
  nextRun: PublicScheduledRun | null;
}

export interface PublicSecretVariable {
  name: string;
  description?: string;
  type: PublicSecretType;
  secret: boolean;
  required: boolean;
  generate: boolean;
  length?: number;
  status: PublicSecretStatus;
  /** Present only for non-secret declarations with a resolved value. */
  value?: string;
}

export interface PublicSecretGroup {
  name: string;
  variables: PublicSecretVariable[];
}

export interface PublicSecretsView {
  groups: PublicSecretGroup[];
  missing: string[];
  undeclared: string[];
}

export interface PublicSecretUndeclaredDeleteResult {
  group: string;
  name: string;
  deleted: boolean;
}

/** ts-api lacks index signatures, so bulk writes use an array of entries. */
export interface PublicSecretValueInput {
  name: string;
  value: string;
}

export interface PublicSecretsRestoreResult {
  restored: {
    groups: number;
    variables: number;
  };
  view: PublicSecretsView;
}

export interface PublicVolume {
  name: string;
  driver: string;
  createdAt: string | null;
  inUse: boolean;
  usedBy: string[];
}

export interface PublicVolumeRemoveResult {
  name: string;
  deleted: boolean;
}

export type PublicVolumeEntryType = "file" | "directory" | "symlink" | "other";

/** One direct child of a Docker volume root, inspected read-only. */
export interface PublicVolumeEntry {
  name: string;
  type: PublicVolumeEntryType;
  /** Apparent recursive bytes without following symlinks; partial when truncated. */
  bytes: number;
  /** ISO-8601 modification time from lstat, or null when unavailable. */
  modifiedAt: string | null;
}

export interface PublicVolumeLabel {
  name: string;
  value: string;
}

/** Read-only metadata and contents summary for one Docker volume. */
export interface PublicVolumeInspection {
  name: string;
  driver: string;
  createdAt: string | null;
  /** Docker volume labels sorted by name. */
  labels: PublicVolumeLabel[];
  inUse: boolean;
  /** Sorted/deduped references such as `container:<name>` and `service:<name>`. */
  usedBy: string[];
  /** Sum of the reported top-level entries (partial when `truncated` is true). */
  totalBytes: number;
  /** Direct children of the volume root sorted by name, capped at 100. */
  entries: PublicVolumeEntry[];
  /** True when entry/scan/depth caps stopped sizing before completion. */
  truncated: boolean;
}

export interface PublicStorageDisk {
  totalBytes: number;
  usedBytes: number;
  freeBytes: number;
}

export interface PublicStorageDefaults {
  logMaxSizeBytes: number;
  logMaxFiles: number;
  runRetentionCount: number;
  runRetentionDays: number;
  repoHistoryCount: number;
  imagePruneAgeDays: number;
  storageRoots: string[];
}

export interface PublicStorageStatus {
  disk: PublicStorageDisk;
  /** Recursive apparent bytes under the controller data directory, without following symlinks. */
  controllerDataBytes: number;
  volumeCount: number;
  unusedVolumeCount: number;
  defaults: PublicStorageDefaults;
}

export type PublicUpdateState = "idle" | "updating" | "succeeded" | "failed";

export type PublicEnvironmentKind = "development" | "staging" | "production" | "custom";

/** Runtime environment identity exposed read-only for web UI branding. */
export interface PublicEnvironment {
  /** True when any DEPLOYER_ENV_NAME/KIND/COLOR value was configured. */
  configured: boolean;
  /** Effective short display name; "Deployer" when unconfigured. */
  name: string;
  /** Effective environment kind; defaults to custom. */
  kind: PublicEnvironmentKind;
  /** Effective preset name (red, amber, blue, green, gray, purple) or #rrggbb. */
  color: string;
}

export interface PublicUpdateStatus {
  /** Version bundled into the running controller build. */
  currentVersion: string;
  /** Highest published semantic version release, or null when unknown. */
  latestVersion: string | null;
  /** True when a newer published release of the trusted repository is available. */
  updateAvailable: boolean;
  /** False outside the managed controller container or when disabled by env. */
  enabled: boolean;
  /** Clear reason self-update is disabled/unavailable; null when enabled. */
  disabledReason: string | null;
  /** Persisted outcome of the current/last update attempt. */
  state: PublicUpdateState;
  fromVersion: string | null;
  toVersion: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  error: string | null;
  /** True when a failed update restored the previous controller container. */
  rolledBack: boolean | null;
  /** Time of the last successful registry check, if any. */
  checkedAt: string | null;
  /** Why the latest release check failed, if it did. */
  checkError: string | null;
}

export interface PublicGraph {
  services: {
    /** Live Swarm services sorted by name, with their persisted `toDelete` mark. */
    list: () => QueryResult<PublicServiceSummary[]>;
    /** Remove one service and drop it from the obsolete set. */
    remove: (name: string) => MutationResult<PublicServiceRemoveResult>;
  };
  deploys: {
    /** Persisted apply/redeploy run summaries, newest first. */
    list: () => QueryResult<PublicDeployRunSummary[]>;
    /** One persisted run summary and its full log output. */
    get: (runId: string) => QueryResult<PublicDeployRun>;
  };
  redeploy: {
    /** Re-apply the last stored package, same as `POST /api/redeploy`. */
    last: () => MutationResult<PublicDeployResult>;
    /** Start re-applying the last stored package and return its running run id. */
    start: () => MutationResult<PublicDeployStartResult>;
  };
  secrets: {
    /** Declarations and statuses; secret values are never returned. */
    view: () => QueryResult<PublicSecretsView>;
    /** Set one declared value and return the updated variable view. */
    setValue: (group: string, name: string, value: string) => MutationResult<PublicSecretVariable>;
    /** Clear one declared stored value and return the updated variable view. */
    deleteValue: (group: string, name: string) => MutationResult<PublicSecretVariable>;
    /** Permanently delete one stored value that is not currently declared. */
    deleteUndeclaredValue: (
      group: string,
      name: string,
    ) => MutationResult<PublicSecretUndeclaredDeleteResult>;
    /** Replace a value declared with `generate: true` and return the updated variable view. */
    generateValue: (group: string, name: string) => MutationResult<PublicSecretVariable>;
    /** Set several declared values atomically and return the updated group view. */
    setGroup: (
      group: string,
      values: PublicSecretValueInput[],
    ) => MutationResult<PublicSecretGroup>;
    /** Canonical pretty-printed JSON plaintext backup, ready to save to a file. */
    backup: () => QueryResult<string>;
    /** Validate and merge a plaintext JSON backup; returns the restored counts and view. */
    restore: (jsonText: string) => MutationResult<PublicSecretsRestoreResult>;
  };
  backups: {
    /** Persisted per-service backup/restore metadata, sorted by service name. */
    list: () => QueryResult<PublicServiceBackupState[]>;
    /** One service's backup/restore metadata; unknown services return 404. */
    get: (service: string) => QueryResult<PublicServiceBackupState>;
    /** Record a completed user-owned backup for a service. */
    recordBackup: (
      service: string,
      snapshot: PublicBackupSnapshotInput,
    ) => MutationResult<PublicServiceBackupState>;
    /** Record a completed user-owned restore for a service. */
    recordRestore: (
      service: string,
      snapshot: PublicBackupSnapshotInput,
    ) => MutationResult<PublicServiceBackupState>;
  };
  schedule: {
    /** The persisted next scheduled run; the controller scheduler triggers due runs automatically. */
    get: () => QueryResult<PublicScheduleState>;
    /** Clear the persisted next scheduled run. */
    clear: () => MutationResult<PublicScheduleState>;
  };
  updates: {
    /** Current controller version, cached registry release check and persisted update state. */
    status: () => QueryResult<PublicUpdateStatus>;
    /** Start a validated self-update to the latest published release of the trusted controller repository. */
    start: () => MutationResult<PublicUpdateStatus>;
  };
  environment: {
    /** Controller environment identity configured with DEPLOYER_ENV_* variables. */
    get: () => QueryResult<PublicEnvironment>;
  };
  storage: {
    /** Disk usage, controller data size, volume counts and effective controller defaults. */
    status: () => QueryResult<PublicStorageStatus>;
  };
  volumes: {
    /** All Docker volumes sorted by name, with in-use references from containers and services. */
    list: () => QueryResult<PublicVolume[]>;
    /** Read-only metadata and top-level contents of one volume; unknown names return 404. */
    inspect: (name: string) => QueryResult<PublicVolumeInspection>;
    /** Remove one unused volume without force; in-use volumes return 409. */
    remove: (name: string) => MutationResult<PublicVolumeRemoveResult>;
  };
}
