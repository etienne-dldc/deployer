import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type {
  PublicDeployResult,
  PublicDeployStartResult,
  PublicEnvironment,
  PublicGraph,
  PublicScheduleState,
  PublicSecretValueInput,
  PublicServiceRemoveResult,
  PublicServiceSummary,
  PublicStorageStatus,
  PublicUpdateStatus,
  PublicVolume,
  PublicVolumeInspection,
  PublicVolumeRemoveResult,
} from "@dldc/deployer-api";
import {
  createBuiltins,
  createEngine,
  parse,
  type TEngine,
  type TGraphOf,
  type TResolver,
} from "@dldc/ts-api/server";
import { webBuiltins } from "@dldc/ts-api/transports/web/builtins";
import { mutationResolver, queryResolver } from "@dldc/ts-api/transports/web/resolvers";
import { BackupNotFoundError, type BackupStore } from "./backup/store.ts";
import { defaultEnvironmentIdentity, type EnvironmentIdentity } from "./config.ts";
import type { DeployRunStore } from "./pipeline/runs.ts";
import type { ScheduleStore } from "./schedule/store.ts";
import { SecretValidationError } from "./secrets/errors.ts";
import type { SecretsStore } from "./secrets/store.ts";
import { compareText } from "./secrets/view.ts";
import type { ObsoleteStore } from "./service/obsolete.ts";
import { UpdateUnavailableError } from "./update/errors.ts";
import { currentControllerVersion } from "./version.ts";

/** The subset of ServiceManager the public services API needs. */
export interface ServicesApi {
  list(): Promise<Array<{ name: string; config: { image: string; replicas: number } }>>;
  inspect(name: string): Promise<unknown>;
  remove(name: string): Promise<null>;
}

/** The existing redeploy handler, shared with `POST /api/redeploy`. */
export type PublicRedeployHandler = () => Promise<PublicDeployResult>;

/** Starts a redeploy and returns its run id once the run record exists. */
export type PublicRedeployStartHandler = () => Promise<PublicDeployStartResult>;

/** Controller self-update API behind the `updates` namespace. */
export interface UpdatesApi {
  status(): Promise<PublicUpdateStatus>;
  start(): Promise<PublicUpdateStatus>;
}

/** Storage/volume API behind the `storage` and `volumes` namespaces. */
export interface PublicStorageApi {
  status(): Promise<PublicStorageStatus>;
  listVolumes(): Promise<PublicVolume[]>;
  inspectVolume(name: string): Promise<PublicVolumeInspection>;
  removeVolume(name: string): Promise<PublicVolumeRemoveResult>;
}

function unavailableUpdateStatus(): PublicUpdateStatus {
  return {
    currentVersion: currentControllerVersion(),
    latestVersion: null,
    updateAvailable: false,
    enabled: false,
    disabledReason: "Controller self-update is not configured on this server.",
    state: "idle",
    fromVersion: null,
    toVersion: null,
    startedAt: null,
    finishedAt: null,
    error: null,
    rolledBack: null,
    checkedAt: null,
    checkError: null,
  };
}

/** Raised when a public API operation targets a service Docker does not know. */
export class ServiceNotFoundError extends Error {
  constructor(name: string) {
    super(`service "${name}" not found`);
    this.name = "ServiceNotFoundError";
  }
}

export type PublicDeployerGraph = TGraphOf<{ PublicGraph: PublicGraph }>;

export interface PublicGraphEngine {
  graph: PublicDeployerGraph;
  engine: TEngine;
}

/**
 * Where the public schema lives. ts-api parses the TypeScript source, so the
 * file itself must be available at runtime.
 *
 * - bundled controller: `dist/public.ts` (copied by the build)
 * - tests and `pnpm dev`: `packages/api/src/public.ts` in the workspace
 */
const PUBLIC_SCHEMA_CANDIDATES = ["./public.ts", "../../api/src/public.ts"];

/**
 * Build the public management engine used by the `/api/graph` standard
 * transport (discovery at `GET /api/graph`, endpoints at `/api/graph/*`).
 *
 * The REST endpoints and this engine share the same helpers below so both
 * surfaces keep identical sorting, validation, not-found and obsolete-mark
 * behavior.
 */
export function createPublicGraphEngine(
  services: ServicesApi,
  secrets: SecretsStore,
  obsolete: ObsoleteStore,
  redeploy: PublicRedeployHandler,
  runs: DeployRunStore,
  backups: BackupStore,
  schedule: ScheduleStore,
  startRedeploy?: PublicRedeployStartHandler,
  updates?: UpdatesApi,
  storage?: PublicStorageApi,
  environment?: EnvironmentIdentity,
): PublicGraphEngine {
  const graph = parse<{ PublicGraph: PublicGraph }>(readPublicSchemaSource(), {
    builtins: createBuiltins({ ...webBuiltins }),
  });
  const requireStorage = (): PublicStorageApi => {
    if (storage === undefined) {
      throw new Error("storage API is not configured");
    }
    return storage;
  };
  const resolvers: TResolver[] = [
    queryResolver(graph.PublicGraph.services.list, () => listServiceSummaries(services, obsolete)),
    mutationResolver(graph.PublicGraph.services.remove, (_context, [name]) =>
      removeService(services, obsolete, name),
    ),
    queryResolver(graph.PublicGraph.deploys.list, () => runs.list()),
    queryResolver(graph.PublicGraph.deploys.get, (_context, [runId]) => runs.get(runId)),
    mutationResolver(graph.PublicGraph.redeploy.last, () => redeploy()),
    mutationResolver(graph.PublicGraph.redeploy.start, async () => {
      if (startRedeploy !== undefined) {
        return await startRedeploy();
      }
      const result = await redeploy();
      return { runId: result.runId };
    }),
    queryResolver(graph.PublicGraph.secrets.view, () => secrets.view()),
    mutationResolver(graph.PublicGraph.secrets.setValue, (_context, [group, name, value]) =>
      secrets.setValue(group, name, value),
    ),
    mutationResolver(graph.PublicGraph.secrets.deleteValue, (_context, [group, name]) =>
      secrets.deleteValue(group, name),
    ),
    mutationResolver(graph.PublicGraph.secrets.deleteUndeclaredValue, (_context, [group, name]) =>
      secrets.deleteUndeclaredValue(group, name),
    ),
    mutationResolver(graph.PublicGraph.secrets.generateValue, (_context, [group, name]) =>
      secrets.generateValue(group, name),
    ),
    mutationResolver(graph.PublicGraph.secrets.setGroup, (_context, [group, values]) =>
      secrets.setGroup(group, valuesToRecord(values)),
    ),
    queryResolver(graph.PublicGraph.secrets.backup, async () => {
      const backup = await secrets.backup();
      return `${JSON.stringify(backup, null, 2)}\n`;
    }),
    mutationResolver(graph.PublicGraph.secrets.restore, (_context, [jsonText]) =>
      secrets.restore(parseBackupText(jsonText)),
    ),
    queryResolver(graph.PublicGraph.backups.list, () => backups.list()),
    queryResolver(graph.PublicGraph.backups.get, async (_context, [service]) => {
      const state = await backups.get(service);
      if (state === null) throw new BackupNotFoundError(service);
      return state;
    }),
    mutationResolver(graph.PublicGraph.backups.recordBackup, (_context, [service, snapshot]) =>
      backups.recordBackup(service, snapshot),
    ),
    mutationResolver(graph.PublicGraph.backups.recordRestore, (_context, [service, snapshot]) =>
      backups.recordRestore(service, snapshot),
    ),
    queryResolver(graph.PublicGraph.schedule.get, async (): Promise<PublicScheduleState> => ({
      nextRun: await schedule.current(),
    })),
    mutationResolver(graph.PublicGraph.schedule.clear, async (): Promise<PublicScheduleState> => ({
      nextRun: await schedule.clear(),
    })),
    queryResolver(graph.PublicGraph.updates.status, async () =>
      updates === undefined ? unavailableUpdateStatus() : await updates.status(),
    ),
    mutationResolver(graph.PublicGraph.updates.start, async () => {
      if (updates === undefined) {
        throw new UpdateUnavailableError(
          "Controller self-update is not configured on this server.",
        );
      }
      return await updates.start();
    }),
    queryResolver(
      graph.PublicGraph.environment.get,
      (): PublicEnvironment => environment ?? defaultEnvironmentIdentity(),
    ),
    queryResolver(graph.PublicGraph.storage.status, () => requireStorage().status()),
    queryResolver(graph.PublicGraph.volumes.list, () => requireStorage().listVolumes()),
    queryResolver(graph.PublicGraph.volumes.inspect, (_context, [name]) =>
      requireStorage().inspectVolume(name),
    ),
    mutationResolver(graph.PublicGraph.volumes.remove, (_context, [name]) =>
      requireStorage().removeVolume(name),
    ),
  ];
  const engine = createEngine({
    graph,
    entries: ["PublicGraph"],
    resolvers,
  });

  return { graph, engine };
}

/** Summaries shared by `GET /api/services` and `services.list`. */
export async function listServiceSummaries(
  services: ServicesApi,
  obsolete: ObsoleteStore,
): Promise<PublicServiceSummary[]> {
  const live = await services.list();
  const obsoleteNames = new Set(await obsolete.read());
  return live
    .map((state) => ({
      name: state.name,
      image: state.config.image,
      replicas: state.config.replicas,
      toDelete: obsoleteNames.has(state.name),
    }))
    .sort((a, b) => compareText(a.name, b.name));
}

/** Removal shared by `DELETE /api/services/:name` and `services.remove`. */
export async function removeService(
  services: ServicesApi,
  obsolete: ObsoleteStore,
  name: string,
): Promise<PublicServiceRemoveResult> {
  const live = await services.inspect(name);
  if (live === null) {
    throw new ServiceNotFoundError(name);
  }

  await services.remove(name);
  await obsolete.remove(name);
  return { name, deleted: true };
}

function valuesToRecord(values: PublicSecretValueInput[]): Record<string, string> {
  const record: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const entry of values) {
    record[entry.name] = entry.value;
  }
  return record;
}

function parseBackupText(jsonText: string): unknown {
  try {
    return JSON.parse(jsonText) as unknown;
  } catch {
    throw new SecretValidationError("secrets backup is not valid JSON");
  }
}

function readPublicSchemaSource(): string {
  const failures: string[] = [];

  for (const candidate of PUBLIC_SCHEMA_CANDIDATES) {
    const path = fileURLToPath(new URL(candidate, import.meta.url));
    try {
      return readFileSync(path, "utf8");
    } catch {
      failures.push(path);
    }
  }

  throw new Error(`cannot find the PublicGraph schema; looked in:\n${failures.join("\n")}`);
}
