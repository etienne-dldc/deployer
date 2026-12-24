import type { ServiceConfig } from "@dldc/deployer-sdk";

export const DEFAULT_LOG_MAX_SIZE_BYTES = 10 * 1024 * 1024;
export const DEFAULT_LOG_MAX_FILES = 3;
export const MIN_LOG_MAX_SIZE_BYTES = 1024;
export const MAX_LOG_MAX_SIZE_BYTES = 1024 * 1024 * 1024;
export const MIN_LOG_MAX_FILES = 1;
export const MAX_LOG_MAX_FILES = 100;

export interface LoggingDefaults {
  maxSizeBytes: number;
  maxFiles: number;
}

export type ServiceLogging = NonNullable<ServiceConfig["logging"]>;

export const DEFAULT_LOGGING: Readonly<LoggingDefaults> = Object.freeze({
  maxSizeBytes: DEFAULT_LOG_MAX_SIZE_BYTES,
  maxFiles: DEFAULT_LOG_MAX_FILES,
});

/** Parse a byte count or a b/k/m/g suffix (case-insensitive, base 1024). */
export function parseByteSize(raw: string): number {
  const match = /^(\d+(?:\.\d+)?)\s*([bkmg])?$/i.exec(raw.trim());
  if (match === null) {
    throw new Error(`invalid byte size ${JSON.stringify(raw)}`);
  }
  const amount = Number(match[1]);
  const suffix = match[2]?.toLowerCase();
  const multiplier =
    suffix === "b"
      ? 1
      : suffix === "k"
        ? 1024
        : suffix === "m"
          ? 1024 * 1024
          : suffix === "g"
            ? 1024 * 1024 * 1024
            : 1;
  const bytes = amount * multiplier;
  if (!Number.isFinite(bytes) || bytes <= 0 || !Number.isInteger(bytes)) {
    throw new Error(`invalid byte size ${JSON.stringify(raw)}`);
  }
  return bytes;
}

export function resolveLoggingDefaults(defaults?: Partial<LoggingDefaults>): LoggingDefaults {
  const resolved: LoggingDefaults = {
    maxSizeBytes: defaults?.maxSizeBytes ?? DEFAULT_LOGGING.maxSizeBytes,
    maxFiles: defaults?.maxFiles ?? DEFAULT_LOGGING.maxFiles,
  };
  validateLoggingBounds(resolved, "controller logging defaults");
  return resolved;
}

export function validateServiceLogging(logging: ServiceLogging | undefined): void {
  if (logging === undefined) return;
  if (typeof logging !== "object" || logging === null || Array.isArray(logging)) {
    throw new Error("service logging must be an object");
  }
  validateLoggingBounds(
    {
      ...(logging.maxSizeBytes === undefined ? {} : { maxSizeBytes: logging.maxSizeBytes }),
      ...(logging.maxFiles === undefined ? {} : { maxFiles: logging.maxFiles }),
    },
    "service logging",
    true,
  );
}

export function effectiveServiceLogging(
  logging: ServiceLogging | undefined,
  defaults: LoggingDefaults,
): LoggingDefaults {
  validateServiceLogging(logging);
  return {
    maxSizeBytes: logging?.maxSizeBytes ?? defaults.maxSizeBytes,
    maxFiles: logging?.maxFiles ?? defaults.maxFiles,
  };
}

/**
 * Keep only per-service overrides that differ from the effective controller
 * default, so explicit defaults compare equal to an absent logging config.
 */
export function canonicalServiceLogging(
  logging: ServiceLogging | undefined,
  defaults: LoggingDefaults,
): ServiceLogging | undefined {
  validateServiceLogging(logging);
  if (logging === undefined) return undefined;
  const canonical: ServiceLogging = {};
  if (logging.maxSizeBytes !== undefined && logging.maxSizeBytes !== defaults.maxSizeBytes) {
    canonical.maxSizeBytes = logging.maxSizeBytes;
  }
  if (logging.maxFiles !== undefined && logging.maxFiles !== defaults.maxFiles) {
    canonical.maxFiles = logging.maxFiles;
  }
  return canonical.maxSizeBytes === undefined && canonical.maxFiles === undefined
    ? undefined
    : canonical;
}

export function toSwarmLogDriver(logging: LoggingDefaults): {
  Name: string;
  Options: Record<string, string>;
} {
  return {
    Name: "json-file",
    Options: {
      "max-size": String(logging.maxSizeBytes),
      "max-file": String(logging.maxFiles),
    },
  };
}

export function fromSwarmLogDriver(
  driver: { Name?: string; Options?: Record<string, string> } | undefined,
  defaults: LoggingDefaults,
): ServiceLogging | undefined {
  if (driver === undefined || driver.Name !== "json-file") return undefined;
  const options = driver.Options ?? {};
  const maxSizeBytes = readOption(options, "max-size", parseByteSize);
  const maxFiles = readOption(options, "max-file", parseLogFiles);
  const logging: ServiceLogging = {
    ...(maxSizeBytes === undefined ? {} : { maxSizeBytes }),
    ...(maxFiles === undefined ? {} : { maxFiles }),
  };
  validateServiceLogging(logging);
  return canonicalServiceLogging(logging, defaults);
}

export function containerLogConfig(logging: LoggingDefaults): {
  Type: "json-file";
  Config: Record<string, string>;
} {
  return {
    Type: "json-file",
    Config: {
      "max-size": String(logging.maxSizeBytes),
      "max-file": String(logging.maxFiles),
    },
  };
}

function readOption<T>(
  options: Record<string, string>,
  key: string,
  parse: (value: string) => T,
): T | undefined {
  if (!Object.hasOwn(options, key)) return undefined;
  const value = options[key];
  if (typeof value !== "string") {
    throw new Error(`invalid logging option ${JSON.stringify(key)}`);
  }
  return parse(value);
}

function parseLogFiles(raw: string): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < MIN_LOG_MAX_FILES || value > MAX_LOG_MAX_FILES) {
    throw new Error(`invalid max-file ${JSON.stringify(raw)}`);
  }
  return value;
}

function validateLoggingBounds(logging: ServiceLogging, label: string, partial = false): void {
  if (logging.maxSizeBytes !== undefined) {
    if (
      !Number.isInteger(logging.maxSizeBytes) ||
      logging.maxSizeBytes < MIN_LOG_MAX_SIZE_BYTES ||
      logging.maxSizeBytes > MAX_LOG_MAX_SIZE_BYTES
    ) {
      throw new Error(
        `${label}: maxSizeBytes must be an integer between ${String(MIN_LOG_MAX_SIZE_BYTES)} and ${String(MAX_LOG_MAX_SIZE_BYTES)}`,
      );
    }
  } else if (!partial) {
    throw new Error(`${label}: maxSizeBytes is required`);
  }
  if (logging.maxFiles !== undefined) {
    if (
      !Number.isInteger(logging.maxFiles) ||
      logging.maxFiles < MIN_LOG_MAX_FILES ||
      logging.maxFiles > MAX_LOG_MAX_FILES
    ) {
      throw new Error(
        `${label}: maxFiles must be an integer between ${String(MIN_LOG_MAX_FILES)} and ${String(MAX_LOG_MAX_FILES)}`,
      );
    }
  } else if (!partial) {
    throw new Error(`${label}: maxFiles is required`);
  }
}
