import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  PublicDeployResult,
  PublicStorageStatus,
  PublicUpdateStatus,
  PublicVolume,
} from "@dldc/deployer-api";
import type { SecretDeclarations, ServiceConfig, ServiceState } from "@dldc/deployer-sdk";
import type { ApiNode } from "@dldc/ts-api/server";
import { createStandardClient, fetchDiscovery } from "@dldc/ts-api/transports/standard/client";
import {
  STANDARD_PROTOCOL_VERSION,
  type TStandardDiscovery,
} from "@dldc/ts-api/transports/standard/types";
import { defaultEnvironmentIdentity, type Config, type EnvironmentIdentity } from "./config.ts";
import { BackupStore } from "./backup/store.ts";
import { NoDeployHistoryError } from "./pipeline/apply.ts";
import { DeployRunStore } from "./pipeline/runs.ts";
import { ScheduleStore } from "./schedule/store.ts";
import {
  createPublicGraphEngine,
  type PublicRedeployHandler,
  type PublicStorageApi,
  type ServicesApi,
  type UpdatesApi,
} from "./public-graph.ts";
import { VolumeInUseError, VolumeNotFoundError } from "./storage/errors.ts";
import { validateVolumeName } from "./storage/host-paths.ts";
import type { ApplyHandler } from "./server.ts";
import { createServer } from "./server.ts";
import { SecretsStore } from "./secrets/store.ts";
import { ObsoleteStore } from "./service/obsolete.ts";
import { UpdateConflictError, UpdateLaunchError, UpdateUnavailableError } from "./update/errors.ts";

const success: ApplyHandler = async () => ({
  runId: "run-1",
  commit: "c0ffee",
  status: "success",
  logs: "hello\n",
});

const successRedeploy: PublicRedeployHandler = async () => ({
  runId: "redeploy-1",
  commit: "c0ffee",
  status: "success",
  logs: "redeployed\n",
});

const servers: ReturnType<typeof createServer>[] = [];
const directories: string[] = [];

function configFor(directory: string): Config {
  return {
    port: 0,
    host: "127.0.0.1",
    publicToken: "test-token",
    rootDir: directory,
    socketPath: join(directory, "deployer.sock"),
    dockerSocket: "/var/run/docker.sock",
    dockerConfigPath: "/root/.docker/config.json",
    runnerImage: "deployer-runner-base:dev",
    runTimeoutMs: 600_000,
    schedulePollIntervalMs: 30_000,
    jobTimeoutMs: 600_000,
    controllerVersion: "0.8.0",
    controllerContainer: "deployer-controller",
    updateDisabled: false,
    updateCheckIntervalMs: 300_000,
    updateHealthTimeoutMs: 120_000,
    logMaxSizeBytes: 10 * 1024 * 1024,
    logMaxFiles: 3,
    runRetentionCount: 100,
    runRetentionDays: 30,
    repoHistoryCount: 100,
    imagePruneAgeDays: 7,
    maintenanceIntervalMs: 21_600_000,
    storageRoots: ["/src/data"],
    environment: defaultEnvironmentIdentity(),
  };
}

function serviceState(name: string, config: ServiceConfig): ServiceState {
  return { name, config, version: 1 };
}

function fakeServices(initial: ServiceState[] = []) {
  const services = new Map(initial.map((service) => [service.name, service]));
  const removed: string[] = [];
  const api: ServicesApi = {
    list: async () => [...services.values()],
    inspect: async (name) => services.get(name) ?? null,
    remove: async (name) => {
      removed.push(name);
      services.delete(name);
      return null;
    },
  };
  return { api, services, removed };
}

function fakeStorage(initial: PublicVolume[] = []) {
  const volumes = new Map(initial.map((volume) => [volume.name, volume]));
  const removed: string[] = [];
  const statusResult: PublicStorageStatus = {
    disk: { totalBytes: 1000, usedBytes: 400, freeBytes: 500 },
    controllerDataBytes: 123,
    volumeCount: initial.length,
    unusedVolumeCount: initial.filter((volume) => !volume.inUse).length,
    defaults: {
      logMaxSizeBytes: 10 * 1024 * 1024,
      logMaxFiles: 3,
      runRetentionCount: 100,
      runRetentionDays: 30,
      repoHistoryCount: 100,
      imagePruneAgeDays: 7,
      storageRoots: ["/src/data"],
    },
  };
  const api: PublicStorageApi = {
    status: async () => statusResult,
    listVolumes: async () => [...volumes.values()],
    inspectVolume: async (name) => {
      validateVolumeName(name);
      const volume = volumes.get(name);
      if (volume === undefined) {
        throw new VolumeNotFoundError(name);
      }
      return {
        name: volume.name,
        driver: volume.driver,
        createdAt: volume.createdAt,
        labels: [{ name: "com.example.owner", value: "test" }],
        inUse: volume.inUse,
        usedBy: [...volume.usedBy],
        totalBytes: 17,
        entries: [
          {
            name: "data.txt",
            type: "file",
            bytes: 17,
            modifiedAt: "2026-01-02T03:04:05.000Z",
          },
        ],
        truncated: false,
      };
    },
    removeVolume: async (name) => {
      validateVolumeName(name);
      const volume = volumes.get(name);
      if (volume === undefined) {
        throw new VolumeNotFoundError(name);
      }
      if (volume.inUse) {
        throw new VolumeInUseError(name, volume.usedBy);
      }
      volumes.delete(name);
      removed.push(name);
      return { name, deleted: true };
    },
  };
  return { api, statusResult, volumes, removed };
}

async function startGraphServer(
  options: {
    services?: ServiceState[];
    obsolete?: string[];
    provider?: ServicesApi;
    declarations?: SecretDeclarations;
    redeploy?: PublicRedeployHandler;
    startRedeploy?: () => Promise<{ runId: string }>;
    updates?: UpdatesApi;
    storage?: PublicStorageApi;
    environment?: EnvironmentIdentity;
  } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), "deployer-public-graph-"));
  directories.push(directory);
  const config = configFor(directory);
  if (options.environment !== undefined) {
    config.environment = options.environment;
  }
  const secrets = new SecretsStore(join(directory, "secrets"));
  const obsolete = new ObsoleteStore(directory);
  const runs = new DeployRunStore(directory);
  const backups = new BackupStore(directory);
  const schedule = new ScheduleStore(directory);
  if (options.obsolete !== undefined) {
    await obsolete.replace(options.obsolete);
  }
  if (options.declarations !== undefined) {
    try {
      await secrets.ensure(options.declarations);
    } catch {
      // Declarations with missing required values are still persisted.
    }
  }
  const fake = fakeServices(options.services);
  const provider = options.provider ?? fake.api;
  const redeploy = options.redeploy ?? successRedeploy;
  const { engine } = createPublicGraphEngine(
    provider,
    secrets,
    obsolete,
    redeploy,
    runs,
    backups,
    schedule,
    options.startRedeploy,
    options.updates,
    options.storage,
    config.environment,
  );
  const server = createServer(
    config,
    success,
    secrets,
    provider,
    obsolete,
    undefined,
    engine,
    backups,
    schedule,
    options.updates,
    options.storage,
  );
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${String(address.port)}`,
    fake,
    obsolete,
    secrets,
    runs,
    backups,
    schedule,
  };
}

function graphEndpoint(baseUrl: string, path: string[]): string {
  return `${baseUrl}/api/graph/${path.map(encodeURIComponent).join(".")}`;
}

function encodeQueryArgs(args: readonly string[]): string {
  if (args.length === 0) return "";
  // Tests only pass plain string arguments to GET queries; JsonURL AQF encodes
  // an array as a parenthesized comma-separated list.
  return `?(${args.map((arg) => encodeURIComponent(arg)).join(",")})`;
}

async function graphQuery(
  baseUrl: string,
  path: string[],
  args: readonly string[] = [],
): Promise<{ status: number; headers: Headers; body: any }> {
  const response = await fetch(`${graphEndpoint(baseUrl, path)}${encodeQueryArgs(args)}`, {
    method: "GET",
  });
  return { status: response.status, headers: response.headers, body: await response.json() };
}

async function graphMutation(
  baseUrl: string,
  path: string[],
  args: unknown[] = [],
): Promise<{ status: number; headers: Headers; body: any }> {
  const response = await fetch(graphEndpoint(baseUrl, path), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(args),
  });
  return { status: response.status, headers: response.headers, body: await response.json() };
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        }),
    ),
  );
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

function collectEndpointPaths(discovery: TStandardDiscovery): string[] {
  const paths: string[] = [];
  const visit = (node: ApiNode): void => {
    if (node.kind === "endpoint") {
      paths.push(node.path.join("."));
      return;
    }
    for (const child of node.children) {
      visit(child);
    }
  };
  for (const entry of discovery.api.entries) {
    visit(entry);
  }
  return paths;
}

describe("/api/graph/* standard transport", () => {
  it("serves the standard discovery document on GET /api/graph and /api/graph/", async () => {
    const { baseUrl } = await startGraphServer();

    for (const suffix of ["", "/"]) {
      const response = await fetch(`${baseUrl}/api/graph${suffix}`);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("application/json");
      expect(response.headers.get("cache-control")).toBe("no-store");
      const discovery = (await response.json()) as TStandardDiscovery;

      expect(discovery.protocolVersion).toBe(STANDARD_PROTOCOL_VERSION);
      expect(discovery.codec).toBe("json");
      expect(discovery.api.entries.map((entry) => entry.name)).toEqual(["PublicGraph"]);
      const endpointPaths = collectEndpointPaths(discovery);
      expect(endpointPaths).toContain("PublicGraph.services.list");
      expect(endpointPaths).toContain("PublicGraph.services.remove");
      expect(endpointPaths).toContain("PublicGraph.environment.get");
      expect(endpointPaths).toContain("PublicGraph.volumes.remove");
      expect(discovery.api.types.map((type) => type.name)).toContain("PublicEnvironment");
      expect(discovery.api.types.map((type) => type.name)).toContain("PublicStorageStatus");

      const environmentEntry = discovery.api.entries[0];
      if (environmentEntry?.kind !== "namespace") {
        throw new Error("expected PublicGraph namespace");
      }
      const environment = environmentEntry.children.find((child) => child.name === "environment");
      if (environment?.kind !== "namespace") {
        throw new Error("expected environment namespace");
      }
      expect(environment.children.find((child) => child.name === "get")).toMatchObject({
        kind: "endpoint",
        path: ["PublicGraph", "environment", "get"],
        returns: { kind: "builtin", name: "QueryResult" },
      });
    }
  });

  it("rejects non-GET discovery requests with 405 and Allow: GET", async () => {
    const { baseUrl } = await startGraphServer();

    for (const [path, method] of [
      ["/api/graph", "POST"],
      ["/api/graph/", "PUT"],
      ["/api/graph", "DELETE"],
    ] as const) {
      const response = await fetch(`${baseUrl}${path}`, { method });
      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("GET");
      expect(response.headers.get("cache-control")).toBe("no-store");
      await expect(response.json()).resolves.toEqual({
        error: "Standard discovery endpoint only accepts GET requests",
      });
    }
  });

  it("is discoverable and callable through the standard client helpers", async () => {
    const { baseUrl } = await startGraphServer({
      environment: {
        configured: true,
        name: "Prod EU",
        kind: "production",
        color: "blue",
      },
    });
    const discoveryUrl = `${baseUrl}/api/graph`;

    const discovery = await fetchDiscovery(discoveryUrl);
    expect(discovery.protocolVersion).toBe(STANDARD_PROTOCOL_VERSION);
    expect(discovery.codec).toBe("json");

    const client = await createStandardClient(discoveryUrl);
    await expect(client.exec(["PublicGraph", "environment", "get"])).resolves.toEqual({
      configured: true,
      name: "Prod EU",
      kind: "production",
      color: "blue",
    });
  });

  it("serves the configured environment identity and defaults when unconfigured", async () => {
    const unconfigured = await startGraphServer();
    const defaultResponse = await graphQuery(unconfigured.baseUrl, [
      "PublicGraph",
      "environment",
      "get",
    ]);
    expect(defaultResponse.status).toBe(200);
    expect(defaultResponse.headers.get("cache-control")).toBe("no-store");
    expect(defaultResponse.body).toEqual({
      configured: false,
      name: "Deployer",
      kind: "custom",
      color: "gray",
    });

    const configured = await startGraphServer({
      environment: {
        configured: true,
        name: "Prod EU",
        kind: "production",
        color: "#123abc",
      },
    });
    const configuredResponse = await graphQuery(configured.baseUrl, [
      "PublicGraph",
      "environment",
      "get",
    ]);
    expect(configuredResponse.status).toBe(200);
    expect(configuredResponse.body).toEqual({
      configured: true,
      name: "Prod EU",
      kind: "production",
      color: "#123abc",
    });
  });

  it("serves unauthenticated service summaries and removes services", async () => {
    const { baseUrl, fake, obsolete } = await startGraphServer({
      services: [
        serviceState("old-site", { image: "nginx:1.27", replicas: 2 }),
        serviceState("caddy", { image: "caddy:2", replicas: 1 }),
      ],
      obsolete: ["old-site", "kept"],
    });

    const listed = await graphQuery(baseUrl, ["PublicGraph", "services", "list"]);
    expect(listed.status).toBe(200);
    expect(listed.headers.get("cache-control")).toBe("no-store");
    expect(listed.body).toEqual([
      { name: "caddy", image: "caddy:2", replicas: 1, toDelete: false },
      { name: "old-site", image: "nginx:1.27", replicas: 2, toDelete: true },
    ]);

    const removed = await graphMutation(
      baseUrl,
      ["PublicGraph", "services", "remove"],
      ["old-site"],
    );
    expect(removed.status).toBe(200);
    expect(removed.body).toEqual({ name: "old-site", deleted: true });
    expect(fake.services.has("old-site")).toBe(false);
    await expect(obsolete.read()).resolves.toEqual(["kept"]);

    const missing = await graphMutation(baseUrl, ["PublicGraph", "services", "remove"], ["ghost"]);
    expect(missing.status).toBe(404);
    expect(missing.body).toEqual({ error: 'service "ghost" not found' });
  });

  it("lists deploy runs newest first and returns full logs without auth", async () => {
    const { baseUrl, runs } = await startGraphServer();
    const olderId = randomUUID();
    const newerId = randomUUID();

    const older = await runs.start({
      runId: olderId,
      kind: "apply",
      startedAt: "2026-01-01T10:00:00.000Z",
    });
    older.append("older line\n");
    await older.finish({ status: "failed", commit: null });

    const newer = await runs.start({
      runId: newerId,
      kind: "redeploy",
      startedAt: "2026-01-02T10:00:00.000Z",
    });
    await newer.setCommit("abcdef1234567890");
    newer.append("newer line 1\n");
    newer.append("newer line 2\n");
    await newer.finish({ status: "success" });

    const listed = await graphQuery(baseUrl, ["PublicGraph", "deploys", "list"]);
    expect(listed.status).toBe(200);
    expect(listed.headers.get("cache-control")).toBe("no-store");
    expect(listed.body).toEqual([
      {
        runId: newerId,
        kind: "redeploy",
        status: "success",
        commit: "abcdef1234567890",
        startedAt: "2026-01-02T10:00:00.000Z",
        finishedAt: expect.any(String),
        nextRun: null,
      },
      {
        runId: olderId,
        kind: "apply",
        status: "failed",
        commit: null,
        startedAt: "2026-01-01T10:00:00.000Z",
        finishedAt: expect.any(String),
        nextRun: null,
      },
    ]);
    expect(listed.body[0]).not.toHaveProperty("logs");

    const detail = await graphQuery(baseUrl, ["PublicGraph", "deploys", "get"], [newerId]);
    expect(detail.status).toBe(200);
    expect(detail.headers.get("cache-control")).toBe("no-store");
    expect(detail.body).toEqual({
      runId: newerId,
      kind: "redeploy",
      status: "success",
      commit: "abcdef1234567890",
      startedAt: "2026-01-02T10:00:00.000Z",
      finishedAt: listed.body[0].finishedAt,
      nextRun: null,
      logs: "newer line 1\nnewer line 2\n",
    });

    const olderDetail = await graphQuery(baseUrl, ["PublicGraph", "deploys", "get"], [olderId]);
    expect(olderDetail.status).toBe(200);
    expect(olderDetail.body).toMatchObject({ status: "failed", logs: "older line\n" });
  });

  it("maps unknown and invalid deploy run ids to 404 and 400", async () => {
    const { baseUrl } = await startGraphServer();
    const unknown = randomUUID();

    const missing = await graphQuery(baseUrl, ["PublicGraph", "deploys", "get"], [unknown]);
    expect(missing.status).toBe(404);
    expect(missing.body).toEqual({ error: `deploy run "${unknown}" not found` });

    const traversal = await graphQuery(baseUrl, ["PublicGraph", "deploys", "get"], ["../escape"]);
    expect(traversal.status).toBe(400);
    expect(traversal.body).toMatchObject({ error: expect.stringMatching(/invalid deploy run id/) });
  });

  it("redeploys the last stored package without auth and returns the run result", async () => {
    const result: PublicDeployResult = {
      runId: "run-redeploy",
      commit: "abcdef1234567890",
      status: "success",
      logs: "redeploy started\nredeploy succeeded\n",
    };
    const redeploy = vi.fn(async (): Promise<PublicDeployResult> => result);
    const { baseUrl } = await startGraphServer({ redeploy });

    const response = await graphMutation(baseUrl, ["PublicGraph", "redeploy", "last"]);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.body).toEqual(result);
    expect(redeploy).toHaveBeenCalledTimes(1);
  });

  it("rejects GET on mutations with 405 without running or mutating state", async () => {
    const redeploy = vi.fn(async (): Promise<PublicDeployResult> => successRedeploy());
    const { baseUrl, fake, obsolete } = await startGraphServer({
      services: [serviceState("old-site", { image: "nginx:1.27", replicas: 1 })],
      obsolete: ["old-site"],
      redeploy,
    });

    const removeResponse = await fetch(
      `${graphEndpoint(baseUrl, ["PublicGraph", "services", "remove"])}${encodeQueryArgs([
        "old-site",
      ])}`,
      { method: "GET" },
    );
    expect(removeResponse.status).toBe(405);
    expect(removeResponse.headers.get("cache-control")).toBe("no-store");
    await expect(removeResponse.json()).resolves.toEqual({
      error: "MutationResult endpoints only accept POST requests",
    });
    expect(fake.services.has("old-site")).toBe(true);
    expect(fake.removed).toEqual([]);
    await expect(obsolete.read()).resolves.toEqual(["old-site"]);

    const redeployResponse = await fetch(
      graphEndpoint(baseUrl, ["PublicGraph", "redeploy", "last"]),
      { method: "GET" },
    );
    expect(redeployResponse.status).toBe(405);
    await expect(redeployResponse.json()).resolves.toEqual({
      error: "MutationResult endpoints only accept POST requests",
    });
    expect(redeploy).not.toHaveBeenCalled();
  });

  it("starts a redeploy without waiting for the run result", async () => {
    const startRedeploy = vi.fn(async () => ({ runId: "run-start" }));
    const { baseUrl } = await startGraphServer({ startRedeploy });

    const response = await graphMutation(baseUrl, ["PublicGraph", "redeploy", "start"]);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.body).toEqual({ runId: "run-start" });
    expect(startRedeploy).toHaveBeenCalledTimes(1);
  });

  it("returns failed redeploy results with their existing status and logs", async () => {
    const result: PublicDeployResult = {
      runId: "run-failed",
      commit: null,
      status: "failed",
      logs: "redeploy started\nredeploy failed\n",
    };
    const { baseUrl } = await startGraphServer({ redeploy: async () => result });

    const response = await graphMutation(baseUrl, ["PublicGraph", "redeploy", "last"]);
    expect(response.status).toBe(200);
    expect(response.body).toEqual(result);
  });

  it("maps public graph redeploy with no history to a 400 error", async () => {
    const { baseUrl } = await startGraphServer({
      redeploy: async () => {
        throw new NoDeployHistoryError();
      },
    });

    const response = await graphMutation(baseUrl, ["PublicGraph", "redeploy", "last"]);
    expect(response.status).toBe(400);
    expect(response.body).toEqual({ error: "no deploy history to redeploy" });
  });

  it("serves secrets view, single writes, generation and bulk writes without auth", async () => {
    const { baseUrl, secrets } = await startGraphServer({
      declarations: {
        app: {
          SECRET: { description: "Secret", required: false },
          ENDPOINT: { secret: false, defaultValue: "default-value" },
          COUNT: { type: "number", secret: false, required: false },
          GEN: { secret: false, generate: true, length: 10 },
          FIXED: { secret: false, required: false },
        },
      },
    });

    const initial = await graphQuery(baseUrl, ["PublicGraph", "secrets", "view"]);
    expect(initial.status).toBe(200);
    expect(initial.body.missing).toEqual([]);
    const appGroup = initial.body.groups.find((group: { name: string }) => group.name === "app");
    expect(appGroup.variables.find((v: { name: string }) => v.name === "ENDPOINT")).toMatchObject({
      status: "default",
      value: "default-value",
    });
    expect(JSON.stringify(initial.body)).not.toContain("SET_SECRET_VALUE");

    const set = await graphMutation(
      baseUrl,
      ["PublicGraph", "secrets", "setValue"],
      ["app", "SECRET", "SET_SECRET_VALUE"],
    );
    expect(set.status).toBe(200);
    expect(set.body).toMatchObject({ name: "SECRET", status: "set" });
    expect(set.body).not.toHaveProperty("value");

    const view = await graphQuery(baseUrl, ["PublicGraph", "secrets", "view"]);
    expect(JSON.stringify(view.body)).not.toContain("SET_SECRET_VALUE");

    const deleted = await graphMutation(
      baseUrl,
      ["PublicGraph", "secrets", "deleteValue"],
      ["app", "SECRET"],
    );
    expect(deleted.status).toBe(200);
    expect(deleted.body).toMatchObject({ name: "SECRET", status: "missing" });

    const generated = await graphMutation(
      baseUrl,
      ["PublicGraph", "secrets", "generateValue"],
      ["app", "GEN"],
    );
    expect(generated.status).toBe(200);
    expect(generated.body).toMatchObject({ name: "GEN", status: "set" });
    expect(generated.body.value).toMatch(/^[A-Za-z0-9]{10}$/);

    const bulk = await graphMutation(
      baseUrl,
      ["PublicGraph", "secrets", "setGroup"],
      [
        "app",
        [
          { name: "SECRET", value: "bulk-secret" },
          { name: "COUNT", value: "42" },
        ],
      ],
    );
    expect(bulk.status).toBe(200);
    expect(bulk.body).toMatchObject({ name: "app" });
    expect(bulk.body.variables.find((v: { name: string }) => v.name === "SECRET")).toMatchObject({
      status: "set",
    });
    expect(bulk.body.variables.find((v: { name: string }) => v.name === "COUNT")).toMatchObject({
      status: "set",
      value: "42",
    });
    await expect(secrets.backup()).resolves.toEqual({
      version: 1,
      groups: {
        app: {
          COUNT: "42",
          GEN: generated.body.value,
          SECRET: "bulk-secret",
        },
      },
    });
  });

  it("deletes undeclared stored values through the public graph", async () => {
    const { baseUrl, secrets } = await startGraphServer({
      declarations: {
        app: { DECLARED: { secret: false, required: false } },
        legacy: {
          DECLARED: { secret: false, required: false },
          OLD: { secret: false, required: false },
        },
      },
    });
    await secrets.setValue("app", "DECLARED", "declared-app");
    await secrets.setValue("legacy", "DECLARED", "declared-legacy");
    await secrets.setValue("legacy", "OLD", "undeclared-value");
    await secrets.ensure({
      app: { DECLARED: { secret: false, required: false } },
      legacy: { DECLARED: { secret: false, required: false } },
    });

    const initial = await graphQuery(baseUrl, ["PublicGraph", "secrets", "view"]);
    expect(initial.body.undeclared).toEqual(["legacy/OLD"]);

    const deleted = await graphMutation(
      baseUrl,
      ["PublicGraph", "secrets", "deleteUndeclaredValue"],
      ["legacy", "OLD"],
    );
    expect(deleted.status).toBe(200);
    expect(deleted.body).toEqual({ group: "legacy", name: "OLD", deleted: true });
    expect(JSON.stringify(deleted.body)).not.toContain("undeclared-value");

    const after = await graphQuery(baseUrl, ["PublicGraph", "secrets", "view"]);
    expect(after.body.undeclared).toEqual([]);
    expect(
      after.body.groups
        .find((group: { name: string }) => group.name === "legacy")
        .variables.find((variable: { name: string }) => variable.name === "DECLARED"),
    ).toMatchObject({ status: "set" });
    await expect(secrets.backup()).resolves.toEqual({
      version: 1,
      groups: {
        app: { DECLARED: "declared-app" },
        legacy: { DECLARED: "declared-legacy" },
      },
    });

    const declared = await graphMutation(
      baseUrl,
      ["PublicGraph", "secrets", "deleteUndeclaredValue"],
      ["legacy", "DECLARED"],
    );
    expect(declared.status).toBe(400);
    expect(declared.body).toMatchObject({ error: expect.stringMatching(/declared/) });

    const missing = await graphMutation(
      baseUrl,
      ["PublicGraph", "secrets", "deleteUndeclaredValue"],
      ["legacy", "OLD"],
    );
    expect(missing.status).toBe(404);

    const invalid = await graphMutation(
      baseUrl,
      ["PublicGraph", "secrets", "deleteUndeclaredValue"],
      ["../escape", "OLD"],
    );
    expect(invalid.status).toBe(400);
  });

  it("backs up canonical pretty JSON and restores from backup text", async () => {
    const source = await startGraphServer({
      declarations: {
        app: {
          SECRET: { required: false },
          NUMBER: { type: "number", secret: false, required: false },
        },
      },
    });
    await source.secrets.setValue("app", "SECRET", "plain-secret");
    await source.secrets.setValue("app", "NUMBER", "42");

    const backup = await graphQuery(source.baseUrl, ["PublicGraph", "secrets", "backup"]);
    expect(backup.status).toBe(200);
    expect(typeof backup.body).toBe("string");
    const expected = {
      version: 1,
      groups: { app: { NUMBER: "42", SECRET: "plain-secret" } },
    };
    expect(backup.body).toBe(`${JSON.stringify(expected, null, 2)}\n`);

    const target = await startGraphServer({
      declarations: {
        app: {
          SECRET: { required: false },
          NUMBER: { type: "number", secret: false, required: false },
          EXTRA: { secret: false, required: false },
        },
      },
    });
    await target.secrets.setValue("app", "EXTRA", "keep-me");

    const restored = await graphMutation(
      target.baseUrl,
      ["PublicGraph", "secrets", "restore"],
      [backup.body],
    );
    expect(restored.status).toBe(200);
    expect(restored.body.restored).toEqual({ groups: 1, variables: 2 });
    expect(JSON.stringify(restored.body)).not.toContain("plain-secret");
    const appGroup = restored.body.view.groups.find(
      (group: { name: string }) => group.name === "app",
    );
    expect(appGroup.variables.find((v: { name: string }) => v.name === "SECRET")).toMatchObject({
      status: "set",
    });
    expect(appGroup.variables.find((v: { name: string }) => v.name === "EXTRA")).toMatchObject({
      status: "set",
      value: "keep-me",
    });

    const invalid = await graphMutation(
      target.baseUrl,
      ["PublicGraph", "secrets", "restore"],
      ["{"],
    );
    expect(invalid.status).toBe(400);
    expect(invalid.body).toEqual({ error: "secrets backup is not valid JSON" });

    const invalidShape = await graphMutation(
      target.baseUrl,
      ["PublicGraph", "secrets", "restore"],
      [JSON.stringify({ version: 2, groups: {} })],
    );
    expect(invalidShape.status).toBe(400);
  });

  it("lists, reads and records service backup metadata without auth", async () => {
    const { baseUrl } = await startGraphServer();

    const initial = await graphQuery(baseUrl, ["PublicGraph", "backups", "list"]);
    expect(initial.status).toBe(200);
    expect(initial.body).toEqual([]);

    const recorded = await graphMutation(
      baseUrl,
      ["PublicGraph", "backups", "recordBackup"],
      [
        "postgres",
        {
          at: "2026-02-01T12:00:00+02:00",
          label: "nightly",
          reference: "backup-42",
          metadata: [{ name: "tool", value: "pg_dump" }],
        },
      ],
    );
    expect(recorded.status).toBe(200);
    expect(recorded.body).toEqual({
      service: "postgres",
      lastBackup: {
        at: "2026-02-01T10:00:00.000Z",
        label: "nightly",
        reference: "backup-42",
        metadata: [{ name: "tool", value: "pg_dump" }],
      },
      lastRestore: null,
    });
    expect(recorded.body.lastBackup).not.toHaveProperty("recordedByRunId");

    const restored = await graphMutation(
      baseUrl,
      ["PublicGraph", "backups", "recordRestore"],
      ["postgres", { label: "restore test" }],
    );
    expect(restored.status).toBe(200);
    expect(restored.body.lastBackup).toEqual(recorded.body.lastBackup);
    expect(restored.body.lastRestore).toMatchObject({
      label: "restore test",
      metadata: [],
    });

    const listed = await graphQuery(baseUrl, ["PublicGraph", "backups", "list"]);
    expect(listed.status).toBe(200);
    expect(listed.body).toEqual([restored.body]);

    const single = await graphQuery(baseUrl, ["PublicGraph", "backups", "get"], ["postgres"]);
    expect(single.status).toBe(200);
    expect(single.body).toEqual(restored.body);

    const missing = await graphQuery(baseUrl, ["PublicGraph", "backups", "get"], ["ghost"]);
    expect(missing.status).toBe(404);
    expect(missing.body).toEqual({
      error: 'backup state for service "ghost" not found',
    });

    const invalidService = await graphMutation(
      baseUrl,
      ["PublicGraph", "backups", "recordBackup"],
      ["bad name", {}],
    );
    expect(invalidService.status).toBe(400);

    const invalidSnapshot = await graphMutation(
      baseUrl,
      ["PublicGraph", "backups", "recordBackup"],
      [
        "postgres",
        {
          metadata: [
            { name: "x", value: "1" },
            { name: "x", value: "2" },
          ],
        },
      ],
    );
    expect(invalidSnapshot.status).toBe(400);
  });

  it("exposes and clears the persisted next scheduled run without auth", async () => {
    const { baseUrl, schedule } = await startGraphServer();

    const initial = await graphQuery(baseUrl, ["PublicGraph", "schedule", "get"]);
    expect(initial.status).toBe(200);
    expect(initial.body).toEqual({ nextRun: null });

    schedule.setPending("550e8400-e29b-41d4-a716-446655440000", {
      at: "2026-03-01T00:00:00Z",
      reason: "nightly",
    });
    await expect(
      schedule.commitPending("550e8400-e29b-41d4-a716-446655440000"),
    ).resolves.toMatchObject({ reason: "nightly" });

    const current = await graphQuery(baseUrl, ["PublicGraph", "schedule", "get"]);
    expect(current.status).toBe(200);
    expect(current.body).toEqual({
      nextRun: {
        at: "2026-03-01T00:00:00.000Z",
        reason: "nightly",
        declaredByRunId: "550e8400-e29b-41d4-a716-446655440000",
        declaredAt: expect.any(String),
      },
    });

    const cleared = await graphMutation(baseUrl, ["PublicGraph", "schedule", "clear"]);
    expect(cleared.status).toBe(200);
    expect(cleared.body).toEqual({ nextRun: null });
    const after = await graphQuery(baseUrl, ["PublicGraph", "schedule", "get"]);
    expect(after.body).toEqual({ nextRun: null });
  });

  it("serves update status and starts updates without auth", async () => {
    const idleStatus: PublicUpdateStatus = {
      currentVersion: "0.8.0",
      latestVersion: "0.9.0",
      updateAvailable: true,
      enabled: true,
      disabledReason: null,
      state: "idle",
      fromVersion: null,
      toVersion: null,
      startedAt: null,
      finishedAt: null,
      error: null,
      rolledBack: null,
      checkedAt: "2026-02-01T00:00:00.000Z",
      checkError: null,
    };
    const updatingStatus: PublicUpdateStatus = {
      ...idleStatus,
      state: "updating",
      fromVersion: "0.8.0",
      toVersion: "0.9.0",
      startedAt: "2026-02-01T00:01:00.000Z",
    };
    const status = vi.fn(async () => idleStatus);
    const start = vi.fn(async () => updatingStatus);
    const { baseUrl } = await startGraphServer({ updates: { status, start } });

    const queried = await graphQuery(baseUrl, ["PublicGraph", "updates", "status"]);
    expect(queried.status).toBe(200);
    expect(queried.headers.get("cache-control")).toBe("no-store");
    expect(queried.body).toEqual(idleStatus);
    expect(status).toHaveBeenCalledTimes(1);
    expect(start).not.toHaveBeenCalled();

    const started = await graphMutation(baseUrl, ["PublicGraph", "updates", "start"]);
    expect(started.status).toBe(200);
    expect(started.headers.get("cache-control")).toBe("no-store");
    expect(started.body).toEqual(updatingStatus);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("reports updates unavailable when the server has no update service", async () => {
    const { baseUrl } = await startGraphServer();

    const status = await graphQuery(baseUrl, ["PublicGraph", "updates", "status"]);
    expect(status.status).toBe(200);
    expect(status.body).toMatchObject({
      enabled: false,
      latestVersion: null,
      updateAvailable: false,
      state: "idle",
      disabledReason: expect.stringContaining("not configured"),
    });

    const start = await graphMutation(baseUrl, ["PublicGraph", "updates", "start"]);
    expect(start.status).toBe(400);
    expect(start.body).toMatchObject({ error: expect.stringContaining("not configured") });
  });

  it("maps update conflicts to 409 and unavailable/launch failures to 400", async () => {
    const updates: UpdatesApi = {
      status: async () => {
        throw new Error("unused");
      },
      start: async () => {
        throw new UpdateConflictError("deploy run is active");
      },
    };
    const conflictServer = await startGraphServer({ updates });
    const conflict = await graphMutation(conflictServer.baseUrl, [
      "PublicGraph",
      "updates",
      "start",
    ]);
    expect(conflict.status).toBe(409);
    expect(conflict.body).toEqual({ error: "deploy run is active" });

    for (const error of [
      new UpdateUnavailableError("updates disabled"),
      new UpdateLaunchError("helper failed to start"),
    ]) {
      const server = await startGraphServer({
        updates: {
          status: async () => {
            throw new Error("unused");
          },
          start: async () => {
            throw error;
          },
        },
      });
      const response = await graphMutation(server.baseUrl, ["PublicGraph", "updates", "start"]);
      expect(response.status).toBe(400);
      expect(response.body).toEqual({ error: error.message });
    }
  });

  it("maps validation and not-found errors to 400/404 JSON errors", async () => {
    const { baseUrl } = await startGraphServer({
      declarations: {
        app: {
          COUNT: { type: "number", secret: false, required: false },
          FIXED: { secret: false, required: false },
        },
      },
    });

    const malformed = await fetch(graphEndpoint(baseUrl, ["PublicGraph", "secrets", "setValue"]), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{",
    });
    expect(malformed.status).toBe(400);
    expect(malformed.headers.get("cache-control")).toBe("no-store");
    await expect(malformed.json()).resolves.toEqual({ error: expect.any(String) });

    const badShape = await fetch(graphEndpoint(baseUrl, ["PublicGraph", "services", "list"]), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "services.list", args: [] }),
    });
    expect(badShape.status).toBe(400);
    await expect(badShape.json()).resolves.toEqual({
      error: "Request body must be a JSON array of args",
    });

    const badGetArgs = await fetch(
      `${graphEndpoint(baseUrl, ["PublicGraph", "services", "list"])}?notanarray`,
      { method: "GET" },
    );
    expect(badGetArgs.status).toBe(400);
    await expect(badGetArgs.json()).resolves.toEqual({
      error: "Query args in the URL must be an array",
    });

    const badArgs = await graphMutation(baseUrl, ["PublicGraph", "secrets", "setValue"], ["app"]);
    expect(badArgs.status).toBe(400);
    expect(badArgs.body).toMatchObject({ error: expect.any(String) });

    const badValue = await graphMutation(
      baseUrl,
      ["PublicGraph", "secrets", "setValue"],
      ["app", "COUNT", "nope"],
    );
    expect(badValue.status).toBe(400);
    expect(badValue.body).toMatchObject({ error: expect.stringMatching(/number/) });

    const notGenerate = await graphMutation(
      baseUrl,
      ["PublicGraph", "secrets", "generateValue"],
      ["app", "FIXED"],
    );
    expect(notGenerate.status).toBe(400);
    expect(notGenerate.body).toMatchObject({ error: expect.stringMatching(/generate/) });

    const unknownName = await graphMutation(
      baseUrl,
      ["PublicGraph", "secrets", "setValue"],
      ["app", "UNKNOWN", "x"],
    );
    expect(unknownName.status).toBe(404);
    expect(unknownName.body).toEqual({
      error: 'secret "app/UNKNOWN" is not declared',
    });

    const unknownGroup = await graphMutation(
      baseUrl,
      ["PublicGraph", "secrets", "setGroup"],
      ["nope", [{ name: "A", value: "x" }]],
    );
    expect(unknownGroup.status).toBe(404);
  });

  it("serves storage status and volume listing/removal with typed errors", async () => {
    const fake = fakeStorage([
      {
        name: "pgdata",
        driver: "local",
        createdAt: "2026-01-01T00:00:00Z",
        inUse: true,
        usedBy: ["container:postgres"],
      },
      {
        name: "scratch",
        driver: "local",
        createdAt: null,
        inUse: false,
        usedBy: [],
      },
    ]);
    const { baseUrl } = await startGraphServer({ storage: fake.api });

    const status = await graphQuery(baseUrl, ["PublicGraph", "storage", "status"]);
    expect(status.status).toBe(200);
    expect(status.headers.get("cache-control")).toBe("no-store");
    expect(status.body).toEqual(fake.statusResult);

    const listed = await graphQuery(baseUrl, ["PublicGraph", "volumes", "list"]);
    expect(listed.status).toBe(200);
    expect(listed.body).toEqual([
      {
        name: "pgdata",
        driver: "local",
        createdAt: "2026-01-01T00:00:00Z",
        inUse: true,
        usedBy: ["container:postgres"],
      },
      {
        name: "scratch",
        driver: "local",
        createdAt: null,
        inUse: false,
        usedBy: [],
      },
    ]);

    const inspected = await graphQuery(baseUrl, ["PublicGraph", "volumes", "inspect"], ["scratch"]);
    expect(inspected.status).toBe(200);
    expect(inspected.headers.get("cache-control")).toBe("no-store");
    expect(inspected.body).toEqual({
      name: "scratch",
      driver: "local",
      createdAt: null,
      labels: [{ name: "com.example.owner", value: "test" }],
      inUse: false,
      usedBy: [],
      totalBytes: 17,
      entries: [
        {
          name: "data.txt",
          type: "file",
          bytes: 17,
          modifiedAt: "2026-01-02T03:04:05.000Z",
        },
      ],
      truncated: false,
    });

    const inspectedInUse = await graphQuery(
      baseUrl,
      ["PublicGraph", "volumes", "inspect"],
      ["pgdata"],
    );
    expect(inspectedInUse.status).toBe(200);
    expect(inspectedInUse.body).toMatchObject({
      name: "pgdata",
      inUse: true,
      usedBy: ["container:postgres"],
    });

    const inspectInvalid = await graphQuery(
      baseUrl,
      ["PublicGraph", "volumes", "inspect"],
      ["../escape"],
    );
    expect(inspectInvalid.status).toBe(400);
    expect(inspectInvalid.body).toMatchObject({ error: expect.stringMatching(/volume name/) });

    const inspectMissing = await graphQuery(
      baseUrl,
      ["PublicGraph", "volumes", "inspect"],
      ["ghost"],
    );
    expect(inspectMissing.status).toBe(404);
    expect(inspectMissing.body).toEqual({ error: 'volume "ghost" not found' });

    const removed = await graphMutation(baseUrl, ["PublicGraph", "volumes", "remove"], ["scratch"]);
    expect(removed.status).toBe(200);
    expect(removed.body).toEqual({ name: "scratch", deleted: true });
    expect(fake.removed).toEqual(["scratch"]);

    const invalid = await graphMutation(
      baseUrl,
      ["PublicGraph", "volumes", "remove"],
      ["../escape"],
    );
    expect(invalid.status).toBe(400);
    expect(invalid.body).toMatchObject({ error: expect.stringMatching(/volume name/) });

    const missing = await graphMutation(baseUrl, ["PublicGraph", "volumes", "remove"], ["ghost"]);
    expect(missing.status).toBe(404);
    expect(missing.body).toEqual({ error: 'volume "ghost" not found' });

    const inUse = await graphMutation(baseUrl, ["PublicGraph", "volumes", "remove"], ["pgdata"]);
    expect(inUse.status).toBe(409);
    expect(inUse.body).toEqual({
      error: 'volume "pgdata" is in use by container:postgres',
    });
  });

  it("returns 500 for unexpected provider failures", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const { baseUrl } = await startGraphServer({
        provider: {
          list: async () => {
            throw new Error("docker unavailable");
          },
          inspect: async () => null,
          remove: async () => null,
        },
      });

      const response = await graphQuery(baseUrl, ["PublicGraph", "services", "list"]);
      expect(response.status).toBe(500);
      expect(response.body).toEqual({ error: "internal server error" });
    } finally {
      spy.mockRestore();
    }
  });
});
