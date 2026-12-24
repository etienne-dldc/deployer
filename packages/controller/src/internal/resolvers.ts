import { fn, type TGraphOf, type TResolver } from "@dldc/ts-api/server";
import type { Graph } from "@dldc/deployer-api";
import { PROTOCOL_VERSION } from "./protocol.ts";
import type { BackupStore } from "../backup/store.ts";
import type { DockerAuthStore } from "../docker/auth.ts";
import type { ImageManager } from "../docker/images.ts";
import type { JobManager } from "../docker/jobs.ts";
import type { NetworkManager } from "../docker/networks.ts";
import type { ServiceManager } from "../docker/services.ts";
import type { ScheduleStore } from "../schedule/store.ts";
import type { SecretsStore } from "../secrets/store.ts";
import { declarationsFromWire, snapshotToWire } from "../secrets/wire.ts";
import type { ObsoleteStore } from "../service/obsolete.ts";
import type { StateStore } from "../state/store.ts";
import type { StorageApi } from "../storage/service.ts";
import { decodeStateValue, encodeStateValue } from "../state/validation.ts";
import { RunKey } from "./run-context.ts";

export type DeployerGraph = TGraphOf<{ Graph: Graph }>;

/**
 * Resolvers behind the internal socket. They are a thin mapping onto the
 * service manager and secrets store: no reconciliation, no defaults, no
 * ownership checks.
 */
export function createResolvers(
  graph: DeployerGraph,
  services: ServiceManager,
  secrets: SecretsStore,
  obsolete: ObsoleteStore,
  networks: NetworkManager,
  images: ImageManager,
  dockerAuth: DockerAuthStore,
  jobs: JobManager,
  backups: BackupStore,
  schedule: ScheduleStore,
  state: StateStore,
  storage?: StorageApi,
): TResolver[] {
  return [
    fn(graph.Graph.meta.version, () => PROTOCOL_VERSION),

    fn(graph.Graph.meta.run, (context) => {
      const run = context.getOrFail(RunKey.Consumer);
      return { id: run.id };
    }),

    fn(graph.Graph.meta.log, (context, [level, message]) => {
      context.getOrFail(RunKey.Consumer).log(level, message);
      return null;
    }),

    fn(graph.Graph.service.inspect, (_context, [name]) => services.inspect(name)),

    fn(graph.Graph.service.list, () => services.list()),

    fn(graph.Graph.service.create, (_context, [name, config]) => services.create(name, config)),

    fn(graph.Graph.service.update, (_context, [name, config, options]) =>
      services.update(name, config, options.version),
    ),

    fn(graph.Graph.service.setObsolete, (context, [names]) => {
      if (!Array.isArray(names) || !names.every((name) => typeof name === "string")) {
        throw new Error("service.setObsolete expects an array of service name strings");
      }
      const run = context.getOrFail(RunKey.Consumer);
      obsolete.setPending(run.id, names);
      return null;
    }),

    fn(graph.Graph.wait.serviceConverged, (_context, [name, options]) =>
      services.serviceConverged(name, options.timeoutMs),
    ),

    fn(graph.Graph.network.ensure, (_context, [name, options]) => networks.ensure(name, options)),

    fn(graph.Graph.secrets.ensure, async (_context, [entries]) => {
      const snapshot = await secrets.ensure(declarationsFromWire(entries));
      return snapshotToWire(snapshot);
    }),

    fn(graph.Graph.image.resolve, (_context, [ref]) => images.resolve(ref)),

    fn(graph.Graph.job.run, (context, [options]) => {
      const run = context.getOrFail(RunKey.Consumer);
      return jobs.run(options, { runId: run.id, log: run.log });
    }),

    fn(graph.Graph.registry.login, (_context, [serverAddress, credentials]) => {
      dockerAuth.authenticate(serverAddress, credentials);
      return null;
    }),

    fn(graph.Graph.backup.list, () => backups.list()),

    fn(graph.Graph.backup.get, (_context, [service]) => backups.get(service)),

    fn(graph.Graph.backup.recordBackup, (context, [service, snapshot]) =>
      backups.recordBackup(service, snapshot, {
        recordedByRunId: context.getOrFail(RunKey.Consumer).id,
      }),
    ),

    fn(graph.Graph.backup.recordRestore, (context, [service, snapshot]) =>
      backups.recordRestore(service, snapshot, {
        recordedByRunId: context.getOrFail(RunKey.Consumer).id,
      }),
    ),

    fn(graph.Graph.schedule.current, () => schedule.current()),

    fn(graph.Graph.schedule.setNextRun, (context, [input]) => {
      const run = context.getOrFail(RunKey.Consumer);
      schedule.setPending(run.id, input);
      return null;
    }),

    fn(graph.Graph.schedule.clearNextRun, (context) => {
      const run = context.getOrFail(RunKey.Consumer);
      schedule.setPending(run.id, null);
      return null;
    }),

    fn(graph.Graph.state.get, async (_context, [namespace, key]) => {
      const value = await state.get(namespace, key);
      return value === null ? null : encodeStateValue(value);
    }),

    fn(graph.Graph.state.list, async (_context, [namespace]) =>
      (await state.list(namespace)).map((entry) => ({
        key: entry.key,
        json: encodeStateValue(entry.value),
      })),
    ),

    fn(graph.Graph.state.set, async (_context, [namespace, key, json]) => {
      const value = decodeStateValue(json);
      await state.set(namespace, key, value);
      return null;
    }),

    fn(graph.Graph.state.delete, (_context, [namespace, key]) => state.delete(namespace, key)),

    fn(graph.Graph.storage.usage, (_context, [request]) => {
      if (storage === undefined) throw new Error("storage API is not configured");
      return storage.usage(request ?? {});
    }),

    fn(graph.Graph.storage.prunePaths, (_context, [options]) => {
      if (storage === undefined) throw new Error("storage API is not configured");
      return storage.prunePaths(options);
    }),

    fn(graph.Graph.storage.inspectVolume, (_context, [name]) => {
      if (storage === undefined) throw new Error("storage API is not configured");
      return storage.inspectVolume(name);
    }),
  ];
}
