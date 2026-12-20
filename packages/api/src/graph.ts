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
  /** Run in the live task when only files changed. */
  reload?: string[];

  healthcheck?: HealthCheck;
  restart?: RestartPolicy;
  update?: UpdateConfig;
  rollback?: UpdateConfig;
  stopGracePeriodMs?: number;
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
  registry: {
    /** Register in-memory credentials for a private registry. */
    login: (serverAddress: string, credentials: RegistryCredentials) => null;
  };
}
