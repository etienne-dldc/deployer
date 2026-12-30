import type Docker from "dockerode";
import type {
  PublicStorageDefaults,
  PublicStorageStatus,
  PublicVolume,
  PublicVolumeInspection,
  PublicVolumeRemoveResult,
} from "@dldc/deployer-api";
import type {
  StoragePathUsage,
  StoragePruneOptions,
  StoragePruneResult,
  StorageUsage,
  StorageUsageRequest,
  StorageVolumeUsage,
} from "@dldc/deployer-sdk";
import type { LoggingDefaults } from "../service/logging.ts";
import { StorageValidationError } from "./errors.ts";
export { StorageValidationError, VolumeInUseError, VolumeNotFoundError } from "./errors.ts";
import { createDockerStorageHelper, type StorageHelperExecutor } from "./helper.ts";
import {
  readDirectoryBytes,
  readDiskUsage,
  validatePrunePath,
  validateStoragePath,
  validateVolumeName,
} from "./host-paths.ts";
import { createVolumeManager, type VolumeManager } from "./volumes.ts";

/** Internal deploy-run Graph storage API. */
export interface StorageApi {
  usage(request?: StorageUsageRequest): Promise<StorageUsage>;
  prunePaths(options: StoragePruneOptions): Promise<StoragePruneResult>;
  inspectVolume(name: string): Promise<PublicVolumeInspection>;
}

/** Public persistence and volume management API plus the internal storage API. */
export interface StorageService extends StorageApi {
  status(): Promise<PublicStorageStatus>;
  listVolumes(): Promise<PublicVolume[]>;
  removeVolume(name: string): Promise<PublicVolumeRemoveResult>;
}

export interface StorageServiceDefaults {
  logMaxSizeBytes: number;
  logMaxFiles: number;
  runRetentionCount: number;
  runRetentionDays: number;
  repoHistoryCount: number;
  imagePruneAgeDays: number;
}

export interface StorageServiceOptions {
  /** Controller data root; disk stats and controllerDataBytes use this path. */
  rootDir: string;
  /** Allowed host storage roots (normalized absolute POSIX paths). */
  storageRoots: readonly string[];
  /** Runner image used for the one-shot path helper container. */
  runnerImage: string;
  loggingDefaults?: LoggingDefaults;
  defaults: StorageServiceDefaults;
  /** Override the host-path helper (tests without Docker). */
  helper?: StorageHelperExecutor;
  /** Override the Docker volume manager (tests without Docker). */
  volumeManager?: VolumeManager;
  helperTimeoutMs?: number;
  now?: () => Date;
}

interface ValidUsageRequest {
  paths: string[];
  volumes: string[];
}

interface ValidPruneOptions {
  path: string;
  maxAgeDays?: number;
  keepNewest?: number;
  dryRun: boolean;
}

const USAGE_REQUEST_KEYS = new Set(["paths", "volumes"]);
const PRUNE_OPTION_KEYS = new Set(["path", "maxAgeDays", "keepNewest", "dryRun"]);

export function createStorageService(
  docker: Docker,
  options: StorageServiceOptions,
): StorageService {
  const roots = [...options.storageRoots];
  const helper =
    options.helper ??
    createDockerStorageHelper(docker, {
      runnerImage: options.runnerImage,
      ...(options.loggingDefaults === undefined
        ? {}
        : { loggingDefaults: options.loggingDefaults }),
      ...(options.helperTimeoutMs === undefined ? {} : { timeoutMs: options.helperTimeoutMs }),
    });
  const volumes = options.volumeManager ?? createVolumeManager(docker);
  const now = options.now ?? (() => new Date());

  function validateUsageRequest(raw: unknown): ValidUsageRequest {
    if (raw === undefined) return { paths: [], volumes: [] };
    if (!isRecord(raw)) {
      throw new StorageValidationError("storage usage request must be an object");
    }
    for (const key of Object.keys(raw)) {
      if (!USAGE_REQUEST_KEYS.has(key)) {
        throw new StorageValidationError(
          `storage usage request: unknown field ${JSON.stringify(key)}`,
        );
      }
    }

    const paths: string[] = [];
    if (raw.paths !== undefined) {
      if (!Array.isArray(raw.paths)) {
        throw new StorageValidationError("storage usage request: paths must be an array");
      }
      for (const entry of raw.paths) {
        const path = validateStoragePath(entry, roots, "storage path");
        if (!paths.includes(path)) paths.push(path);
      }
    }

    const volumeNames: string[] = [];
    if (raw.volumes !== undefined) {
      if (!Array.isArray(raw.volumes)) {
        throw new StorageValidationError("storage usage request: volumes must be an array");
      }
      for (const entry of raw.volumes) {
        const name = validateVolumeName(entry, "volume name");
        if (!volumeNames.includes(name)) volumeNames.push(name);
      }
    }

    return { paths, volumes: volumeNames };
  }

  function validatePruneOptions(raw: unknown): ValidPruneOptions {
    if (!isRecord(raw)) {
      throw new StorageValidationError("storage prune options must be an object");
    }
    for (const key of Object.keys(raw)) {
      if (!PRUNE_OPTION_KEYS.has(key)) {
        throw new StorageValidationError(
          `storage prune options: unknown field ${JSON.stringify(key)}`,
        );
      }
    }

    const path = validatePrunePath(raw.path, roots);

    let maxAgeDays: number | undefined;
    if (raw.maxAgeDays !== undefined) {
      if (
        typeof raw.maxAgeDays !== "number" ||
        !Number.isInteger(raw.maxAgeDays) ||
        raw.maxAgeDays < 1
      ) {
        throw new StorageValidationError("prune maxAgeDays must be a positive integer");
      }
      maxAgeDays = raw.maxAgeDays;
    }

    let keepNewest: number | undefined;
    if (raw.keepNewest !== undefined) {
      if (
        typeof raw.keepNewest !== "number" ||
        !Number.isInteger(raw.keepNewest) ||
        raw.keepNewest < 0
      ) {
        throw new StorageValidationError("prune keepNewest must be an integer >= 0");
      }
      keepNewest = raw.keepNewest;
    }

    if (maxAgeDays === undefined && keepNewest === undefined) {
      throw new StorageValidationError("prune requires maxAgeDays or keepNewest");
    }

    let dryRun = false;
    if (raw.dryRun !== undefined) {
      if (typeof raw.dryRun !== "boolean") {
        throw new StorageValidationError("prune dryRun must be a boolean");
      }
      dryRun = raw.dryRun;
    }

    return {
      path,
      ...(maxAgeDays === undefined ? {} : { maxAgeDays }),
      ...(keepNewest === undefined ? {} : { keepNewest }),
      dryRun,
    };
  }

  return {
    async usage(rawRequest = {}) {
      const request = validateUsageRequest(rawRequest);
      const [disk, controllerDataBytes, pathUsage, volumeUsage] = await Promise.all([
        readDiskUsage(options.rootDir),
        readDirectoryBytes(options.rootDir),
        request.paths.length === 0
          ? Promise.resolve<StoragePathUsage[]>([])
          : helper.usage(request.paths),
        request.volumes.length === 0
          ? Promise.resolve<StorageVolumeUsage[]>([])
          : volumes.volumeUsage(request.volumes),
      ]);
      return {
        disk,
        controllerDataBytes,
        paths: pathUsage,
        volumes: volumeUsage,
      };
    },

    async prunePaths(rawOptions) {
      const pruneOptions = validatePruneOptions(rawOptions);
      const result = await helper.prune({
        path: pruneOptions.path,
        ...(pruneOptions.maxAgeDays === undefined ? {} : { maxAgeDays: pruneOptions.maxAgeDays }),
        ...(pruneOptions.keepNewest === undefined ? {} : { keepNewest: pruneOptions.keepNewest }),
        dryRun: pruneOptions.dryRun,
        nowMs: now().getTime(),
      });
      return {
        path: pruneOptions.path,
        dryRun: pruneOptions.dryRun,
        ...result,
      };
    },

    async status() {
      const [disk, controllerDataBytes, listedVolumes] = await Promise.all([
        readDiskUsage(options.rootDir),
        readDirectoryBytes(options.rootDir),
        volumes.listVolumes(),
      ]);
      const defaults: PublicStorageDefaults = {
        logMaxSizeBytes: options.defaults.logMaxSizeBytes,
        logMaxFiles: options.defaults.logMaxFiles,
        runRetentionCount: options.defaults.runRetentionCount,
        runRetentionDays: options.defaults.runRetentionDays,
        repoHistoryCount: options.defaults.repoHistoryCount,
        imagePruneAgeDays: options.defaults.imagePruneAgeDays,
        storageRoots: [...roots],
      };
      return {
        disk,
        controllerDataBytes,
        volumeCount: listedVolumes.length,
        unusedVolumeCount: listedVolumes.filter((volume) => !volume.inUse).length,
        defaults,
      };
    },

    async listVolumes() {
      const listed = await volumes.listVolumes();
      return listed.map((volume): PublicVolume => ({
        name: volume.name,
        driver: volume.driver,
        createdAt: volume.createdAt,
        inUse: volume.inUse,
        usedBy: [...volume.usedBy],
      }));
    },

    async inspectVolume(name) {
      const validated = validateVolumeName(name, "volume name");
      const metadata = await volumes.inspectVolume(validated);
      const contents = await helper.inspectVolume(validated);
      return {
        name: metadata.name,
        driver: metadata.driver,
        createdAt: metadata.createdAt,
        labels: metadata.labels.map((label) => ({ name: label.name, value: label.value })),
        inUse: metadata.inUse,
        usedBy: [...metadata.usedBy],
        totalBytes: contents.totalBytes,
        entries: contents.entries.map((entry) => ({ ...entry })),
        truncated: contents.truncated,
      };
    },

    removeVolume(name) {
      return volumes.removeVolume(name);
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
