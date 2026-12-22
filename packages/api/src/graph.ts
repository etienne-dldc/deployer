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
}
