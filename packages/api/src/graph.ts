export type LogLevel = "debug" | "info" | "warn" | "error";

export interface EnvVar {
  name: string;
  value: string;
}

export interface Label {
  name: string;
  value: string;
}

export interface ServicePort {
  target: number;
  published: number;
}

export interface ServiceNetwork {
  name: string;
  aliases?: string[];
}

export interface ServiceMount {
  type: "bind" | "volume";
  source: string;
  target: string;
  readOnly?: boolean;
}

export interface ServiceFile {
  /** Absolute path inside the container. */
  target: string;
  content: string;
  mode?: number;
}

export interface HealthCheck {
  test: string[];
  intervalMs?: number;
  timeoutMs?: number;
  retries?: number;
  startPeriodMs?: number;
}

export interface RestartPolicy {
  condition: "none" | "on-failure" | "any";
  delayMs?: number;
  maxAttempts?: number;
  windowMs?: number;
}

export interface UpdateConfig {
  parallelism?: number;
  delayMs?: number;
  order?: "start-first" | "stop-first";
  failureAction?: "pause" | "continue" | "rollback";
  monitorMs?: number;
  maxFailureRatio?: number;
}

/**
 * The service shape accepted by the controller.
 *
 * ts-api does not support index signatures, so env vars and labels cross the
 * RPC boundary as arrays of `{ name, value }`. The controller converts them to
 * Swarm's map form internally.
 */
export interface ServiceConfig {
  image: string;
  replicas: number;
  /**
   * Arguments for the image's entrypoint. Replaces the image's CMD and keeps
   * its ENTRYPOINT (`docker run` / Compose `command` semantics).
   */
  command?: string[];
  env?: EnvVar[];
  ports?: ServicePort[];
  labels?: Label[];

  networks?: ServiceNetwork[];
  mounts?: ServiceMount[];

  /** Config files owned by the deployer, bind-mounted read-only at target. */
  files?: ServiceFile[];
  /** Run in every live task when only files changed and no task roll is needed. */
  reload?: string[];

  healthcheck?: HealthCheck;
  restart?: RestartPolicy;
  update?: UpdateConfig;
  rollback?: UpdateConfig;
  stopGracePeriodMs?: number;
  /**
   * Docker json-file log rotation overrides. Unspecified fields inherit the
   * controller defaults (10 MiB per file, 3 files); defaults are omitted from
   * inspected configs so `equal()` stays stable.
   */
  logging?: {
    maxSizeBytes?: number;
    maxFiles?: number;
  };
}

export interface JobRunOptions {
  image: string;
  /** Arguments for the image's entrypoint, like `docker run` (keeps ENTRYPOINT). */
  command?: string[];
  /** Environment variables passed to the job container. Values are never logged. */
  env?: EnvVar[];
  labels?: Label[];
  /** Optional Swarm/overlay networks to attach the job container to. */
  networks?: ServiceNetwork[];
  /** Host bind or named volume mounts, same shape as `ServiceConfig.mounts`. */
  mounts?: ServiceMount[];
  /** Optional wall-clock cap; clamped to the controller's job timeout cap. */
  timeoutMs?: number;
}

export interface JobRunResult {
  exitCode: number;
  /** Captured stdout/stderr (bounded); output is also streamed to the run log. */
  output: string;
}

export interface ServiceState {
  name: string;
  config: ServiceConfig;
  version: number;
}

export interface ServiceVersion {
  version: number;
}

export interface RunInfo {
  id: string;
  digest?: string;
}

export interface WaitServiceOptions {
  timeoutMs?: number;
}

export interface NetworkEnsureOptions {
  attachable?: boolean;
}

export type SecretType = "string" | "number" | "boolean" | "json";

/**
 * A secret declaration, modelled on env-manager's `EnvMetadata`.
 *
 * Declarations are the source of truth: the controller persists them on every
 * apply, so the public API and the future UI can list what a package needs,
 * including the keys that are still missing.
 */
export interface SecretDeclaration {
  /** Shown by `GET /api/secrets` and in the UI. */
  description?: string;
  /** Defaults to "string". Validated on every ensure. */
  type?: SecretType;
  /** Defaults to true. `false` means the value may be read back over the API. */
  secret?: boolean;
  /** Defaults to true. A required value that is absent fails `ensure`. */
  required?: boolean;
  /** Exact value length; string type only. Also the length used by `generate`. */
  length?: number;
  /** Generate and store a random value when no value is set (string type only). */
  generate?: boolean;
  /**
   * Used when no value is set and nothing is generated. Never persisted.
   * Requires `secret: false`: the declaration ships in the package, so a
   * default cannot be a secret.
   */
  defaultValue?: string;
}

/**
 * Wire form of one secret declaration.
 *
 * The public context uses nested records (`group -> name -> declaration`), but
 * ts-api does not support index signatures, so the RPC boundary carries an
 * array of entries instead. The harness converts between the two shapes.
 */
export interface SecretDeclarationEntry {
  group: string;
  name: string;
  declaration: SecretDeclaration;
}

export interface SecretValueEntry {
  group: string;
  name: string;
  value: string;
}

/** Wire form of the resolved secret snapshot returned by `secrets.ensure`. */
export interface SecretSnapshotWire {
  values: SecretValueEntry[];
  generated: string[];
  undeclared: string[];
}

/** Runtime credentials registered by a deploy package for a private registry. */
export interface RegistryCredentials {
  username?: string;
  password?: string;
  identityToken?: string;
}

export interface BackupMetadataEntry {
  name: string;
  value: string;
}

/**
 * Metadata recorded about a backup or restore owned by the deploy package.
 *
 * The controller never performs backups or restores: it only persists this
 * metadata so later runs and operators know when the last one happened and
 * what it covered.
 */
export interface BackupSnapshotInput {
  /** ISO-8601 timestamp; defaults to the controller's current time. */
  at?: string;
  /** Short human-readable label or location of the backup artifact. */
  label?: string;
  /** Opaque identifier or path for the backup artifact. */
  reference?: string;
  /** Extra key/value details about what the snapshot covered. */
  metadata?: BackupMetadataEntry[];
}

export interface BackupSnapshot {
  at: string;
  label?: string;
  reference?: string;
  metadata: BackupMetadataEntry[];
  /** Run that recorded this snapshot when it came from a deploy run. */
  recordedByRunId?: string;
}

export interface ServiceBackupState {
  service: string;
  lastBackup: BackupSnapshot | null;
  lastRestore: BackupSnapshot | null;
}

export interface NextRunInput {
  /** ISO-8601 timestamp when the next run should start. */
  at: string;
  /** Optional reason or description for the next run. */
  reason?: string;
}

export interface ScheduledRun {
  at: string;
  reason?: string;
  /** Run that declared this schedule. */
  declaredByRunId?: string;
  /** When the schedule was declared. */
  declaredAt?: string;
}

/**
 * Wire form of one generic package state entry.
 *
 * ts-api cannot express arbitrary JSON values directly, so the opaque value
 * crosses the internal socket as JSON text and is parsed by the harness.
 */
export interface StateEntryWire {
  key: string;
  json: string;
}

/** Host storage usage for one path under a configured storage root. */
export interface StoragePathUsage {
  path: string;
  exists: boolean;
  /** Apparent size sum of files and symlinks below the path, without following symlinks. */
  bytes: number;
  files: number;
  directories: number;
  /** ISO-8601 modification time of the path itself, or null when missing. */
  modifiedAt: string | null;
}

/** Docker volume usage for one named volume. */
export interface StorageVolumeUsage {
  name: string;
  exists: boolean;
  driver: string | null;
  createdAt: string | null;
  inUse: boolean;
  /** Sorted/deduped references such as `container:<name>` and `service:<name>`. */
  usedBy: string[];
}

/** Controller filesystem usage for the disk holding the controller root. */
export interface StorageDiskUsage {
  totalBytes: number;
  usedBytes: number;
  freeBytes: number;
}

export interface StorageUsageRequest {
  paths?: string[];
  volumes?: string[];
}

export interface StorageUsage {
  disk: StorageDiskUsage;
  /** Recursive apparent bytes under the controller data directory, without following symlinks. */
  controllerDataBytes: number;
  paths: StoragePathUsage[];
  volumes: StorageVolumeUsage[];
}

/** One direct child entry removed (or eligible for removal in a dry run). */
export interface StoragePruneEntry {
  name: string;
  /** Host path of the direct child entry. */
  path: string;
  bytes: number;
  modifiedAt: string;
}

export interface StoragePruneOptions {
  /** Absolute, normalized path strictly below one configured storage root. */
  path: string;
  /** Delete only entries older than this many days (integer >= 1). */
  maxAgeDays?: number;
  /** Always keep the newest N entries (integer >= 0). */
  keepNewest?: number;
  /** Report candidates without deleting them. Defaults to false. */
  dryRun?: boolean;
}

export interface StoragePruneResult {
  path: string;
  dryRun: boolean;
  removedCount: number;
  keptCount: number;
  reclaimedBytes: number;
  /** Removed/candidate entries, newest first, capped at 100. */
  removed: StoragePruneEntry[];
  truncated: boolean;
}

export type StorageVolumeEntryType = "file" | "directory" | "symlink" | "other";

/** One direct child of a Docker volume root, inspected read-only. */
export interface StorageVolumeEntry {
  name: string;
  type: StorageVolumeEntryType;
  /** Apparent recursive bytes without following symlinks; partial when truncated. */
  bytes: number;
  /** ISO-8601 modification time from lstat, or null when unavailable. */
  modifiedAt: string | null;
}

/** Read-only metadata and contents summary for one Docker volume. */
export interface StorageVolumeInspection {
  name: string;
  driver: string;
  createdAt: string | null;
  /** Docker volume labels sorted by name. */
  labels: Label[];
  inUse: boolean;
  /** Sorted/deduped references such as `container:<name>` and `service:<name>`. */
  usedBy: string[];
  /** Sum of the reported top-level entries (partial when `truncated` is true). */
  totalBytes: number;
  /** Direct children of the volume root sorted by name, capped at 100. */
  entries: StorageVolumeEntry[];
  /** True when entry/scan/depth caps stopped sizing before completion. */
  truncated: boolean;
}

/**
 * The ts-api schema. The same `Graph` is the server's resolver contract and the
 * client's type source. Keep this file self-contained and declarations-only:
 * `parseFromFile` reads its source text.
 */
export interface Graph {
  meta: {
    version: () => string;
    run: () => RunInfo;
    log: (level: LogLevel, message: string) => null;
  };
  service: {
    inspect: (name: string) => ServiceState | null;
    list: () => ServiceState[];
    create: (name: string, config: ServiceConfig) => ServiceVersion;
    update: (name: string, config: ServiceConfig, options: ServiceVersion) => ServiceVersion;
    setObsolete: (names: string[]) => null;
  };
  wait: {
    serviceConverged: (name: string, options: WaitServiceOptions) => null;
  };
  network: {
    ensure: (name: string, options: NetworkEnsureOptions) => boolean;
  };
  secrets: {
    ensure: (declarations: SecretDeclarationEntry[]) => SecretSnapshotWire;
  };
  image: {
    resolve: (ref: string) => string;
  };
  job: {
    /** Run one ephemeral container, wait for it, stream output, then remove it. */
    run: (options: JobRunOptions) => JobRunResult;
  };
  registry: {
    /** Register in-memory credentials for a private registry. */
    login: (serverAddress: string, credentials: RegistryCredentials) => null;
  };
  backup: {
    /** Persisted per-service backup/restore state, sorted by service name. */
    list: () => ServiceBackupState[];
    /** One service's backup/restore state, or null when nothing is recorded. */
    get: (service: string) => ServiceBackupState | null;
    /** Record a completed backup for a service. */
    recordBackup: (service: string, snapshot: BackupSnapshotInput) => ServiceBackupState;
    /** Record a completed restore for a service. */
    recordRestore: (service: string, snapshot: BackupSnapshotInput) => ServiceBackupState;
  };
  schedule: {
    /** The currently persisted next scheduled run, if any. */
    current: () => ScheduledRun | null;
    /** Declare the next scheduled run for the current run; committed on completion. */
    setNextRun: (input: NextRunInput) => null;
    /** Clear the next scheduled run for the current run; committed on completion. */
    clearNextRun: () => null;
  };
  state: {
    /** Read one opaque package value as JSON text, or null when absent. */
    get: (namespace: string, key: string) => string | null;
    /** List one namespace's entries sorted by key; values are JSON text. */
    list: (namespace: string) => StateEntryWire[];
    /** Persist one opaque JSON value immediately; encoded as JSON text. */
    set: (namespace: string, key: string, json: string) => null;
    /** Delete one key; returns true when it existed. */
    delete: (namespace: string, key: string) => boolean;
  };
  storage: {
    /** Measure controller disk usage, allowed host paths and Docker volumes. */
    usage: (request: StorageUsageRequest) => StorageUsage;
    /** Delete old direct children of an allowed host path (dry run supported). */
    prunePaths: (options: StoragePruneOptions) => StoragePruneResult;
    /** Read-only metadata and top-level contents summary of one Docker volume. */
    inspectVolume: (name: string) => StorageVolumeInspection;
  };
}
