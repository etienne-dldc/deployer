import { join, posix, resolve } from "node:path";
import { DEFAULT_SCHEDULER_POLL_INTERVAL_MS } from "./schedule/scheduler.ts";
import {
  DEFAULT_LOG_MAX_FILES,
  DEFAULT_LOG_MAX_SIZE_BYTES,
  parseByteSize,
} from "./service/logging.ts";
import { currentControllerVersion } from "./version.ts";

export const ENVIRONMENT_KINDS = ["development", "staging", "production", "custom"] as const;
export type EnvironmentKind = (typeof ENVIRONMENT_KINDS)[number];

export const ENVIRONMENT_COLOR_PRESETS = [
  "red",
  "amber",
  "blue",
  "green",
  "gray",
  "purple",
] as const;
export type EnvironmentColorPreset = (typeof ENVIRONMENT_COLOR_PRESETS)[number];
export type EnvironmentColor = EnvironmentColorPreset | `#${string}`;

export interface EnvironmentIdentity {
  /** True when any of DEPLOYER_ENV_NAME/KIND/COLOR was configured. */
  configured: boolean;
  /** Effective short display name; unconfigured instances use "Deployer". */
  name: string;
  /** Effective environment kind; defaults to custom. */
  kind: EnvironmentKind;
  /** Effective color preset name or lowercase #rrggbb value. */
  color: EnvironmentColor;
}

export interface Config {
  port: number;
  host: string;
  publicToken: string;
  /**
   * Controller root holding `repo/` (the deploy git repository) and `run/`
   * (socket, scratch space). It must be a host path mounted at the same
   * location in the controller and in deploy run containers, so the bind mounts
   * the controller passes to Swarm resolve on the host.
   */
  rootDir: string;
  /** Path of the internal Unix socket used by deploy-code runs. */
  socketPath: string;
  /** Docker socket the controller connects to. */
  dockerSocket: string;
  /**
   * Docker CLI config JSON whose `auths` registry credentials are forwarded to
   * Swarm service create/update and image pulls.
   */
  dockerConfigPath: string;
  /**
   * Image that runs deploy packages. It only needs Node and the harness; the
   * artifact is mounted read-only, so no per-deploy image is built.
   */
  runnerImage: string;
  /** Wall-clock cap for one deploy run. */
  runTimeoutMs: number;
  /** Polling cadence for due `ctx.schedule.setNextRun` declarations. */
  schedulePollIntervalMs: number;
  /** Controller-wide wall-clock cap for one `ctx.job.run` container. */
  jobTimeoutMs: number;
  /** Version bundled into this controller build (from root package.json). */
  controllerVersion: string;
  /** Managed controller container name inspected/replaced by self-update. */
  controllerContainer: string;
  /** Explicitly disable controller self-update and registry checks. */
  updateDisabled: boolean;
  /** Cache lifetime for registry release checks. */
  updateCheckIntervalMs: number;
  /** How long the update helper waits for the replacement to become healthy. */
  updateHealthTimeoutMs: number;
  /** Default per-file cap for bounded Docker json-file logs. */
  logMaxSizeBytes: number;
  /** Default number of rotated Docker json-file logs to keep. */
  logMaxFiles: number;
  /** Maximum number of completed deploy runs kept by retention. */
  runRetentionCount: number;
  /** Runs older than this many days are eligible for retention pruning. */
  runRetentionDays: number;
  /** Maximum number of recent commits kept when compacting deploy history. */
  repoHistoryCount: number;
  /** Unused images newer than this many days are never pruned. */
  imagePruneAgeDays: number;
  /** Delay between idle disk-maintenance passes. */
  maintenanceIntervalMs: number;
  /** Host paths deploy packages may inspect/prune through the storage API. */
  storageRoots: string[];
  /** Optional UI environment identity configured with DEPLOYER_ENV_* variables. */
  environment: EnvironmentIdentity;
}

const DEFAULT_PORT = 8787;
const DEFAULT_HOST = "0.0.0.0";
const DEFAULT_ROOT_DIR = ".deployer";
const DEFAULT_DOCKER_SOCKET = "/var/run/docker.sock";
const DEFAULT_DOCKER_CONFIG = "/root/.docker/config.json";
const DEFAULT_RUNNER_IMAGE = "deployer-runner-base:dev";
const DEFAULT_RUN_TIMEOUT_MS = 600_000;
const DEFAULT_JOB_TIMEOUT_MS = 600_000;
const DEFAULT_CONTROLLER_CONTAINER = "deployer-controller";
const DEFAULT_UPDATE_CHECK_INTERVAL_MS = 300_000;
const DEFAULT_UPDATE_HEALTH_TIMEOUT_MS = 120_000;
const DEFAULT_RUN_RETENTION_COUNT = 100;
const DEFAULT_RUN_RETENTION_DAYS = 30;
const DEFAULT_REPO_HISTORY_COUNT = 100;
const DEFAULT_IMAGE_PRUNE_AGE_DAYS = 7;
const DEFAULT_MAINTENANCE_INTERVAL_MS = 6 * 60 * 60 * 1000;
const DEFAULT_STORAGE_ROOTS = ["/src/data"];
const MAX_ENVIRONMENT_NAME_LENGTH = 32;

const DEFAULT_ENVIRONMENT_NAME = "Deployer";

const DEFAULT_ENVIRONMENT_COLOR_BY_KIND: Record<EnvironmentKind, EnvironmentColorPreset> = {
  development: "blue",
  staging: "amber",
  production: "red",
  custom: "gray",
};

const DEFAULT_ENVIRONMENT_NAME_BY_KIND: Record<EnvironmentKind, string> = {
  development: "Development",
  staging: "Staging",
  production: "Production",
  custom: DEFAULT_ENVIRONMENT_NAME,
};

export function defaultEnvironmentIdentity(): EnvironmentIdentity {
  return {
    configured: false,
    name: DEFAULT_ENVIRONMENT_NAME,
    kind: "custom",
    color: DEFAULT_ENVIRONMENT_COLOR_BY_KIND.custom,
  };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const publicToken = env.DEPLOYER_TOKEN;
  if (!publicToken || publicToken.trim() === "") {
    throw new Error("DEPLOYER_TOKEN is required; refusing to start without it");
  }

  const rootDir = absolutePath(env.DEPLOYER_DATA_DIR, DEFAULT_ROOT_DIR);

  return {
    port: parsePort(env.PORT),
    host: env.HOST?.trim() || DEFAULT_HOST,
    publicToken,
    rootDir,
    socketPath: absolutePath(env.DEPLOYER_SOCKET_PATH, join(rootDir, "run", "deployer.sock")),
    dockerSocket: env.DOCKER_SOCKET?.trim() || DEFAULT_DOCKER_SOCKET,
    dockerConfigPath: env.DEPLOYER_DOCKER_CONFIG?.trim() || DEFAULT_DOCKER_CONFIG,
    runnerImage: env.DEPLOYER_RUNNER_IMAGE?.trim() || DEFAULT_RUNNER_IMAGE,
    runTimeoutMs: parsePositive(
      env.DEPLOYER_RUN_TIMEOUT_MS,
      DEFAULT_RUN_TIMEOUT_MS,
      "DEPLOYER_RUN_TIMEOUT_MS",
    ),
    schedulePollIntervalMs: parsePositive(
      env.DEPLOYER_SCHEDULE_POLL_INTERVAL_MS,
      DEFAULT_SCHEDULER_POLL_INTERVAL_MS,
      "DEPLOYER_SCHEDULE_POLL_INTERVAL_MS",
    ),
    jobTimeoutMs: parsePositive(
      env.DEPLOYER_JOB_TIMEOUT_MS,
      DEFAULT_JOB_TIMEOUT_MS,
      "DEPLOYER_JOB_TIMEOUT_MS",
    ),
    controllerVersion: currentControllerVersion(),
    controllerContainer: env.DEPLOYER_CONTROLLER_CONTAINER?.trim() || DEFAULT_CONTROLLER_CONTAINER,
    updateDisabled: parseBoolean(env.DEPLOYER_UPDATE_DISABLED, false, "DEPLOYER_UPDATE_DISABLED"),
    updateCheckIntervalMs: parsePositive(
      env.DEPLOYER_UPDATE_CHECK_INTERVAL_MS,
      DEFAULT_UPDATE_CHECK_INTERVAL_MS,
      "DEPLOYER_UPDATE_CHECK_INTERVAL_MS",
    ),
    updateHealthTimeoutMs: parsePositive(
      env.DEPLOYER_UPDATE_HEALTH_TIMEOUT_MS,
      DEFAULT_UPDATE_HEALTH_TIMEOUT_MS,
      "DEPLOYER_UPDATE_HEALTH_TIMEOUT_MS",
    ),
    logMaxSizeBytes: parseByteSizeEnv(
      env.DEPLOYER_LOG_MAX_SIZE,
      DEFAULT_LOG_MAX_SIZE_BYTES,
      "DEPLOYER_LOG_MAX_SIZE",
    ),
    logMaxFiles: parsePositive(
      env.DEPLOYER_LOG_MAX_FILES,
      DEFAULT_LOG_MAX_FILES,
      "DEPLOYER_LOG_MAX_FILES",
    ),
    runRetentionCount: parsePositive(
      env.DEPLOYER_RUN_RETENTION_COUNT,
      DEFAULT_RUN_RETENTION_COUNT,
      "DEPLOYER_RUN_RETENTION_COUNT",
    ),
    runRetentionDays: parsePositive(
      env.DEPLOYER_RUN_RETENTION_DAYS,
      DEFAULT_RUN_RETENTION_DAYS,
      "DEPLOYER_RUN_RETENTION_DAYS",
    ),
    repoHistoryCount: parsePositive(
      env.DEPLOYER_REPO_HISTORY_COUNT,
      DEFAULT_REPO_HISTORY_COUNT,
      "DEPLOYER_REPO_HISTORY_COUNT",
    ),
    imagePruneAgeDays: parsePositive(
      env.DEPLOYER_IMAGE_PRUNE_AGE_DAYS,
      DEFAULT_IMAGE_PRUNE_AGE_DAYS,
      "DEPLOYER_IMAGE_PRUNE_AGE_DAYS",
    ),
    maintenanceIntervalMs: parsePositive(
      env.DEPLOYER_MAINTENANCE_INTERVAL_MS,
      DEFAULT_MAINTENANCE_INTERVAL_MS,
      "DEPLOYER_MAINTENANCE_INTERVAL_MS",
    ),
    storageRoots: parseStorageRoots(env.DEPLOYER_STORAGE_ROOTS),
    environment: parseEnvironmentIdentity(env),
  };
}

function parseEnvironmentIdentity(env: NodeJS.ProcessEnv): EnvironmentIdentity {
  const rawName = env.DEPLOYER_ENV_NAME;
  const rawKind = env.DEPLOYER_ENV_KIND;
  const rawColor = env.DEPLOYER_ENV_COLOR;
  const hasName = rawName !== undefined && rawName.trim() !== "";
  const hasKind = rawKind !== undefined && rawKind.trim() !== "";
  const hasColor = rawColor !== undefined && rawColor.trim() !== "";

  const explicitName = hasName ? parseEnvironmentName(rawName) : undefined;
  const explicitKind = hasKind ? parseEnvironmentKind(rawKind) : undefined;
  const explicitColor = hasColor ? parseEnvironmentColor(rawColor) : undefined;
  const kind =
    explicitKind ?? (explicitName === undefined ? "custom" : inferEnvironmentKind(explicitName));
  const name = explicitName ?? DEFAULT_ENVIRONMENT_NAME_BY_KIND[kind] ?? DEFAULT_ENVIRONMENT_NAME;
  const color = explicitColor ?? DEFAULT_ENVIRONMENT_COLOR_BY_KIND[kind];

  return {
    configured: hasName || hasKind || hasColor,
    name,
    kind,
    color,
  };
}

function parseEnvironmentName(raw: string): string {
  if (hasControlCharacters(raw)) {
    throw new Error(
      `Invalid DEPLOYER_ENV_NAME=${JSON.stringify(raw)}: name must not contain control characters`,
    );
  }
  const name = raw.trim().replace(/\s+/g, " ");
  if (name === "") {
    throw new Error(`Invalid DEPLOYER_ENV_NAME=${JSON.stringify(raw)}: name must not be empty`);
  }
  if (Array.from(name).length > MAX_ENVIRONMENT_NAME_LENGTH) {
    throw new Error(
      `Invalid DEPLOYER_ENV_NAME=${JSON.stringify(raw)}: name must be at most ${String(MAX_ENVIRONMENT_NAME_LENGTH)} characters`,
    );
  }
  return name;
}

function parseEnvironmentKind(raw: string): EnvironmentKind {
  const kind = raw.trim().toLowerCase();
  if (!ENVIRONMENT_KINDS.includes(kind as EnvironmentKind)) {
    throw new Error(
      `Invalid DEPLOYER_ENV_KIND=${JSON.stringify(raw)}: expected development, staging, production, or custom`,
    );
  }
  return kind as EnvironmentKind;
}

function parseEnvironmentColor(raw: string): EnvironmentColor {
  const color = raw.trim().toLowerCase();
  if (
    ENVIRONMENT_COLOR_PRESETS.includes(color as EnvironmentColorPreset) ||
    /^#[0-9a-f]{6}$/.test(color)
  ) {
    return color as EnvironmentColor;
  }
  throw new Error(
    `Invalid DEPLOYER_ENV_COLOR=${JSON.stringify(raw)}: expected red, amber, blue, green, gray, purple, or #rrggbb`,
  );
}

function hasControlCharacters(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function inferEnvironmentKind(name: string): EnvironmentKind {
  const normalized = name.toLowerCase();
  if (normalized === "development") return "development";
  if (normalized === "staging") return "staging";
  if (normalized === "production") return "production";
  return "custom";
}

function parseStorageRoots(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === "") {
    return [...DEFAULT_STORAGE_ROOTS];
  }

  const roots: string[] = [];
  const entries = raw.split(",");
  for (const entry of entries) {
    const value = entry.trim();
    if (value === "") {
      throw new Error(
        `Invalid DEPLOYER_STORAGE_ROOTS=${JSON.stringify(raw)}: empty entry is not allowed`,
      );
    }
    if (value.includes("\0")) {
      throw new Error(
        `Invalid DEPLOYER_STORAGE_ROOTS=${JSON.stringify(raw)}: path must not contain NUL`,
      );
    }
    if (!posix.isAbsolute(value)) {
      throw new Error(
        `Invalid DEPLOYER_STORAGE_ROOTS=${JSON.stringify(raw)}: path ${JSON.stringify(value)} must be absolute`,
      );
    }
    const normalized = posix.resolve(value);
    if (normalized === "." || normalized === "") {
      throw new Error(
        `Invalid DEPLOYER_STORAGE_ROOTS=${JSON.stringify(raw)}: invalid path ${JSON.stringify(value)}`,
      );
    }
    if (!roots.includes(normalized)) {
      roots.push(normalized);
    }
  }

  if (roots.length === 0) {
    throw new Error(`Invalid DEPLOYER_STORAGE_ROOTS=${JSON.stringify(raw)}: no roots configured`);
  }
  return roots;
}

function parseBoolean(raw: string | undefined, fallback: boolean, name: string): boolean {
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = raw.trim().toLowerCase();
  if (value === "1" || value === "true" || value === "yes" || value === "on") return true;
  if (value === "0" || value === "false" || value === "no" || value === "off") return false;
  throw new Error(`Invalid ${name}=${JSON.stringify(raw)}`);
}

function parseByteSizeEnv(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  try {
    return parseByteSize(raw);
  } catch {
    throw new Error(`Invalid ${name}=${JSON.stringify(raw)}`);
  }
}

function parsePositive(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }

  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`Invalid ${name}=${JSON.stringify(raw)}`);
  }

  return value;
}

function absolutePath(raw: string | undefined, fallback: string): string {
  const value = raw?.trim();
  return resolve(value === undefined || value === "" ? fallback : value);
}

function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") {
    return DEFAULT_PORT;
  }

  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`Invalid PORT=${JSON.stringify(raw)}`);
  }

  return port;
}
