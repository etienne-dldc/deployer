import { readFileSync } from "node:fs";
import { createEngine, parse, type TEngine } from "@dldc/ts-api/server";
import { fileURLToPath } from "node:url";
import type { Graph } from "@dldc/deployer-api";
import type { BackupStore } from "../backup/store.ts";
import type { DockerAuthStore } from "../docker/auth.ts";
import type { ImageManager } from "../docker/images.ts";
import type { JobManager } from "../docker/jobs.ts";
import type { NetworkManager } from "../docker/networks.ts";
import type { ServiceManager } from "../docker/services.ts";
import type { ScheduleStore } from "../schedule/store.ts";
import type { SecretsStore } from "../secrets/store.ts";
import type { ObsoleteStore } from "../service/obsolete.ts";
import { StateStore } from "../state/store.ts";
import type { StorageApi } from "../storage/service.ts";
import { createResolvers, type DeployerGraph } from "./resolvers.ts";

/**
 * Where the Graph schema lives. ts-api parses the TypeScript source, so the
 * file itself must be available at runtime.
 *
 * - bundled controller: `dist/graph.ts` (copied by the build)
 * - tests and `pnpm dev`: `packages/api/src/graph.ts` in the workspace
 */
const SCHEMA_CANDIDATES = ["./graph.ts", "../../../api/src/graph.ts"];

export interface DeployerEngine {
  graph: DeployerGraph;
  engine: TEngine;
}

/**
 * Build the ts-api engine from the SDK's schema source.
 *
 * Parsing the same file the SDK types come from keeps one wire contract, and
 * lets ts-api validate arguments and results on the controller side.
 */
export function createDeployerEngine(
  services: ServiceManager,
  secrets: SecretsStore,
  obsolete: ObsoleteStore,
  networks: NetworkManager,
  images: ImageManager,
  dockerAuth: DockerAuthStore,
  jobs: JobManager,
  backups: BackupStore,
  schedule: ScheduleStore,
  state: StateStore = new StateStore(backups.rootDir),
  storage?: StorageApi,
): DeployerEngine {
  const graph = parse<{ Graph: Graph }>(readSchemaSource());
  const engine = createEngine({
    graph,
    entries: ["Graph"],
    resolvers: createResolvers(
      graph,
      services,
      secrets,
      obsolete,
      networks,
      images,
      dockerAuth,
      jobs,
      backups,
      schedule,
      state,
      storage,
    ),
  });

  return { graph, engine };
}

function readSchemaSource(): string {
  const failures: string[] = [];

  for (const candidate of SCHEMA_CANDIDATES) {
    const path = fileURLToPath(new URL(candidate, import.meta.url));
    try {
      return readFileSync(path, "utf8");
    } catch {
      failures.push(path);
    }
  }

  throw new Error(`cannot find the Graph schema; looked in:\n${failures.join("\n")}`);
}
