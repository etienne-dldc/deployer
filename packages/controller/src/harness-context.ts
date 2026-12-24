import { readFile, readdir } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import type {
  BackupSnapshotInput,
  DeployContext,
  DeployLogger,
  DeployServiceApi,
  JobRunOptions,
  JobRunResult,
  LogLevel,
  NextRunInput,
  RegistryCredentials,
  RunInfo,
  ScheduledRun,
  SecretDeclarationEntry,
  SecretDeclarations,
  SecretSnapshot,
  SecretSnapshotWire,
  SecretValues,
  ServiceBackupState,
  ServiceState,
  ServiceVersion,
  StateEntry,
  StateEntryWire,
  StateValue,
  StoragePruneOptions,
  StoragePruneResult,
  StorageUsage,
  StorageUsageRequest,
  StorageVolumeInspection,
  WaitServiceOptions,
} from "@dldc/deployer-sdk";
import { equal } from "./internal/equal.ts";
import {
  decodeStateValue,
  encodeStateValue,
  validateStateKey,
  validateStateNamespace,
} from "./state/validation.ts";

/** A single Graph call; the harness binds it to the run's socket and token. */
export type HarnessCall = <T>(path: string[], args: unknown[]) => Promise<T>;

export interface Harness {
  context: DeployContext;
  /**
   * Log calls are fire-and-forget so deploy code can write `log.info("…")`
   * without awaiting. The harness waits for the queue after the deploy
   * function returns, so the last lines still reach the apply log.
   */
  flushLogs(): Promise<void>;
}

export interface HarnessOptions {
  packageDir: string;
  call: HarnessCall;
}

/**
 * Build the `DeployContext` handed to a package's default export.
 *
 * Kept separate from the harness entry point so it can be tested without a
 * container: everything it touches is the call function and the package
 * directory.
 */
export async function createHarness(options: HarnessOptions): Promise<Harness> {
  const packageDir = resolve(options.packageDir);
  const run = await options.call<RunInfo>(["Graph", "meta", "run"], []);

  const pending: Promise<unknown>[] = [];
  const log = logger((level, message) => {
    pending.push(options.call(["Graph", "meta", "log"], [level, message]).catch(() => undefined));
  });

  const service: DeployServiceApi = {
    list: () => options.call<ServiceState[]>(["Graph", "service", "list"], []),
    inspect: (name) => options.call<ServiceState | null>(["Graph", "service", "inspect"], [name]),
    create: (name, config) =>
      options.call<ServiceVersion>(["Graph", "service", "create"], [name, config]),
    update: (name, config, version) =>
      options.call<ServiceVersion>(["Graph", "service", "update"], [name, config, version]),
    setObsolete: (names) => options.call<null>(["Graph", "service", "setObsolete"], [names]),
  };

  const context: DeployContext = {
    run,
    packageDir,
    log,
    service,
    wait: {
      async serviceConverged(name: string, waitOptions?: WaitServiceOptions): Promise<void> {
        await options.call<null>(["Graph", "wait", "serviceConverged"], [name, waitOptions ?? {}]);
      },
    },
    network: {
      ensure: (name, networkOptions) =>
        options.call<boolean>(["Graph", "network", "ensure"], [name, networkOptions ?? {}]),
    },
    secrets: {
      async ensure(declarations: SecretDeclarations): Promise<SecretSnapshot> {
        const snapshot = await options.call<SecretSnapshotWire>(
          ["Graph", "secrets", "ensure"],
          [secretDeclarationEntries(declarations)],
        );
        return secretSnapshotFromWire(snapshot);
      },
    },
    image: {
      resolve: (ref) => options.call<string>(["Graph", "image", "resolve"], [ref]),
    },
    job: {
      run: (jobOptions: JobRunOptions) =>
        options.call<JobRunResult>(["Graph", "job", "run"], [jobOptions]),
    },
    registry: {
      login: (serverAddress: string, credentials: RegistryCredentials) =>
        options.call<null>(["Graph", "registry", "login"], [serverAddress, credentials]),
    },
    state: {
      async get<T = StateValue>(namespace: string, key: string): Promise<T | null> {
        validateStateNamespace(namespace);
        validateStateKey(key);
        const json = await options.call<string | null>(["Graph", "state", "get"], [namespace, key]);
        return json === null ? null : (decodeStateValue(json) as T);
      },
      async list<T = StateValue>(namespace: string): Promise<StateEntry<T>[]> {
        validateStateNamespace(namespace);
        const entries = await options.call<StateEntryWire[]>(
          ["Graph", "state", "list"],
          [namespace],
        );
        return entries.map((entry) => ({
          key: entry.key,
          value: decodeStateValue(entry.json) as T,
        }));
      },
      async set<T = StateValue>(namespace: string, key: string, value: T): Promise<void> {
        validateStateNamespace(namespace);
        validateStateKey(key);
        const json = encodeStateValue(value);
        await options.call<null>(["Graph", "state", "set"], [namespace, key, json]);
      },
      async delete(namespace: string, key: string): Promise<boolean> {
        validateStateNamespace(namespace);
        validateStateKey(key);
        return await options.call<boolean>(["Graph", "state", "delete"], [namespace, key]);
      },
    },
    backup: {
      list: () => options.call<ServiceBackupState[]>(["Graph", "backup", "list"], []),
      get: (service) =>
        options.call<ServiceBackupState | null>(["Graph", "backup", "get"], [service]),
      recordBackup: (service: string, snapshot?: BackupSnapshotInput) =>
        options.call<ServiceBackupState>(
          ["Graph", "backup", "recordBackup"],
          [service, snapshot ?? {}],
        ),
      recordRestore: (service: string, snapshot?: BackupSnapshotInput) =>
        options.call<ServiceBackupState>(
          ["Graph", "backup", "recordRestore"],
          [service, snapshot ?? {}],
        ),
    },
    schedule: {
      current: () => options.call<ScheduledRun | null>(["Graph", "schedule", "current"], []),
      async setNextRun(input: NextRunInput): Promise<void> {
        await options.call<null>(["Graph", "schedule", "setNextRun"], [input]);
      },
      async clearNextRun(): Promise<void> {
        await options.call<null>(["Graph", "schedule", "clearNextRun"], []);
      },
    },
    storage: {
      usage: (request?: StorageUsageRequest) =>
        options.call<StorageUsage>(["Graph", "storage", "usage"], [request ?? {}]),
      prunePaths: (pruneOptions: StoragePruneOptions) =>
        options.call<StoragePruneResult>(["Graph", "storage", "prunePaths"], [pruneOptions]),
      inspectVolume: (name: string) =>
        options.call<StorageVolumeInspection>(["Graph", "storage", "inspectVolume"], [name]),
    },
    equal,
    readAsset: (path) => readFile(resolveAsset(packageDir, path)),
    readTextAsset: async (path) => readFile(resolveAsset(packageDir, path), "utf8"),
    listAssets: (path) => listAssets(packageDir, path),
  };

  return {
    context,
    flushLogs: async () => {
      await Promise.allSettled(pending.splice(0));
    },
  };
}

function secretDeclarationEntries(declarations: SecretDeclarations): SecretDeclarationEntry[] {
  const entries: SecretDeclarationEntry[] = [];
  for (const [group, variables] of Object.entries(declarations)) {
    for (const [name, declaration] of Object.entries(variables)) {
      entries.push({ group, name, declaration });
    }
  }
  return entries;
}

function secretSnapshotFromWire(snapshot: SecretSnapshotWire): SecretSnapshot {
  const values: SecretValues = {};
  for (const entry of snapshot.values) {
    let group = Object.hasOwn(values, entry.group) ? values[entry.group] : undefined;
    if (group === undefined) {
      group = {};
      Object.defineProperty(values, entry.group, {
        value: group,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    Object.defineProperty(group, entry.name, {
      value: entry.value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return {
    values,
    generated: snapshot.generated,
    undeclared: snapshot.undeclared,
  };
}

function logger(sink: (level: LogLevel, message: string) => void): DeployLogger {
  return {
    debug: (message) => sink("debug", message),
    info: (message) => sink("info", message),
    warn: (message) => sink("warn", message),
    error: (message) => sink("error", message),
  };
}

/**
 * Resolve a package-relative path, refusing anything that escapes the package
 * root. `..` is checked after resolution, so symlink-free traversal is enough.
 */
function resolveAsset(packageDir: string, path: string): string {
  const target = resolve(packageDir, path);
  if (target !== packageDir && !target.startsWith(`${packageDir}${sep}`)) {
    throw new Error(`asset path escapes the package: ${path}`);
  }

  return target;
}

async function listAssets(packageDir: string, path: string): Promise<string[]> {
  const root = resolveAsset(packageDir, path);
  const files: string[] = [];

  async function walk(directory: string): Promise<void> {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      const absolute = join(directory, entry.name);
      if (entry.isDirectory()) {
        await walk(absolute);
      } else if (entry.isFile()) {
        files.push(relative(root, absolute));
      }
    }
  }

  await walk(root);
  return files.sort();
}
