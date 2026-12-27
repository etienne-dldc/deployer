import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ServiceConfig, ServiceState } from "@dldc/deployer-sdk";
import { defaultEnvironmentIdentity, type Config } from "./config.ts";
import { NoDeployHistoryError } from "./pipeline/apply.ts";
import type { ApplyHandler, RedeployHandler, ServicesApi } from "./server.ts";
import { MAX_APPLY_BYTES, createServer } from "./server.ts";
import { SecretsStore } from "./secrets/store.ts";
import { ObsoleteStore } from "./service/obsolete.ts";
import { InvalidPackageError } from "@dldc/deployer-artifact";

const baseConfig: Config = {
  port: 0,
  host: "127.0.0.1",
  publicToken: "test-token",
  rootDir: "/tmp/deployer-test",
  socketPath: "/tmp/deployer-test/run/deployer.sock",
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

const success: ApplyHandler = async () => ({
  runId: "run-1",
  commit: "c0ffee",
  status: "success",
  logs: "hello\n",
});

const servers: ReturnType<typeof createServer>[] = [];
const directories: string[] = [];
const authHeaders = { authorization: "Bearer test-token" };

function configFor(directory: string): Config {
  return {
    ...baseConfig,
    rootDir: directory,
    socketPath: join(directory, "run", "deployer.sock"),
  };
}

async function listen(server: ReturnType<typeof createServer>): Promise<string> {
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}`;
}

function createFakeServices(initial: ServiceState[] = []) {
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

async function startServer(
  apply: ApplyHandler = success,
  redeploy?: RedeployHandler,
): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "deployer-server-"));
  directories.push(directory);
  const secrets = new SecretsStore(join(directory, "secrets"));
  const server = createServer(
    configFor(directory),
    apply,
    secrets,
    createFakeServices().api,
    new ObsoleteStore(directory),
    redeploy,
  );
  return listen(server);
}

async function startServicesServer(
  options: {
    services?: ServiceState[];
    obsolete?: string[];
    provider?: ServicesApi;
  } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), "deployer-services-api-"));
  directories.push(directory);
  const obsolete = new ObsoleteStore(directory);
  if (options.obsolete !== undefined) {
    await obsolete.replace(options.obsolete);
  }
  const fake = createFakeServices(options.services);
  const server = createServer(
    configFor(directory),
    success,
    new SecretsStore(join(directory, "secrets")),
    options.provider ?? fake.api,
    obsolete,
  );
  return { baseUrl: await listen(server), fake, obsolete };
}

function serviceState(name: string, config: ServiceConfig): ServiceState {
  return { name, config, version: 1 };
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

describe("controller server", () => {
  it("answers the health check", async () => {
    const baseUrl = await startServer();
    const response = await fetch(`${baseUrl}/status`);

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe("ok");
  });

  it("rejects apply without the public token", async () => {
    const baseUrl = await startServer();
    const response = await fetch(`${baseUrl}/api/apply`, { method: "POST" });

    expect(response.status).toBe(401);
  });

  it("applies a tar and returns the run result", async () => {
    let received: { tar: Uint8Array; message?: string } | undefined;
    const baseUrl = await startServer(async (request) => {
      received = request;
      return { runId: "run-1", commit: "c0ffee", status: "success", logs: "hello\n" };
    });

    const response = await fetch(`${baseUrl}/api/apply?message=first+deploy`, {
      method: "POST",
      headers: {
        authorization: "Bearer test-token",
        "content-type": "application/x-tar",
      },
      body: new Uint8Array([1, 2, 3]),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ runId: "run-1", status: "success" });
    expect(received?.tar).toEqual(new Uint8Array([1, 2, 3]));
    expect(received?.message).toBe("first deploy");
  });

  it("maps an invalid archive to 400", async () => {
    const baseUrl = await startServer(async () => {
      throw new InvalidPackageError("archive entry escapes the package: ../x");
    });

    const response = await fetch(`${baseUrl}/api/apply`, {
      method: "POST",
      headers: { authorization: "Bearer test-token", "content-type": "application/x-tar" },
      body: new Uint8Array([1]),
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringContaining("escapes"),
    });
  });

  it("rejects an empty body and an oversized body", async () => {
    const baseUrl = await startServer();

    const empty = await fetch(`${baseUrl}/api/apply`, {
      method: "POST",
      headers: { authorization: "Bearer test-token" },
      body: new Uint8Array(),
    });
    expect(empty.status).toBe(400);

    const big = await fetch(`${baseUrl}/api/apply`, {
      method: "POST",
      headers: { authorization: "Bearer test-token", "content-type": "application/x-tar" },
      body: new Uint8Array(MAX_APPLY_BYTES + 1),
    });
    expect(big.status).toBe(413);
  });

  it("redeploys the last package with auth and an optional message", async () => {
    let received: { message?: string } | undefined;
    const baseUrl = await startServer(success, async (request) => {
      received = request;
      return { runId: "run-2", commit: "abcdef", status: "success", logs: "redeployed\n" };
    });

    const unauthorized = await fetch(`${baseUrl}/api/redeploy`, { method: "POST" });
    expect(unauthorized.status).toBe(401);
    await expect(unauthorized.json()).resolves.toEqual({ error: "unauthorized" });

    const response = await fetch(`${baseUrl}/api/redeploy?message=hourly+image+refresh`, {
      method: "POST",
      headers: {
        authorization: "Bearer test-token",
        "content-type": "application/octet-stream",
      },
      body: new Uint8Array([1, 2, 3]),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({
      runId: "run-2",
      commit: "abcdef",
      status: "success",
      logs: "redeployed\n",
    });
    expect(received).toEqual({ message: "hourly image refresh" });
  });

  it("maps a redeploy with no history to 400", async () => {
    const baseUrl = await startServer(success, async () => {
      throw new NoDeployHistoryError();
    });

    const response = await fetch(`${baseUrl}/api/redeploy`, {
      method: "POST",
      headers: authHeaders,
    });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "no deploy history to redeploy" });
  });

  it("serves public graph redeploy through the existing redeploy handler", async () => {
    let received: { message?: string } | undefined;
    const baseUrl = await startServer(success, async (request) => {
      received = request;
      return { runId: "run-graph", commit: "abcdef", status: "success", logs: "redeployed\n" };
    });

    const response = await fetch(`${baseUrl}/api/graph/PublicGraph.redeploy.last`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "[]",
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({
      runId: "run-graph",
      commit: "abcdef",
      status: "success",
      logs: "redeployed\n",
    });
    expect(received).toEqual({});
  });

  it("serves unauthenticated GET graph queries through the lazy engine fallback", async () => {
    const { baseUrl } = await startServicesServer({
      services: [serviceState("caddy", { image: "caddy:2", replicas: 1 })],
    });

    const response = await fetch(`${baseUrl}/api/graph/PublicGraph.services.list`, {
      method: "GET",
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual([
      { name: "caddy", image: "caddy:2", replicas: 1, toDelete: false },
    ]);
  });

  it("serves standard graph discovery and rejects GET on graph mutations", async () => {
    let redeployed = false;
    const baseUrl = await startServer(success, async () => {
      redeployed = true;
      return { runId: "run-graph", commit: "abcdef", status: "success", logs: "" };
    });

    const mutation = await fetch(`${baseUrl}/api/graph/PublicGraph.redeploy.last`, {
      method: "GET",
    });
    expect(mutation.status).toBe(405);
    expect(redeployed).toBe(false);
    await expect(mutation.json()).resolves.toEqual({
      error: "MutationResult endpoints only accept POST requests",
    });

    const graph = await fetch(`${baseUrl}/api/graph`, { method: "GET" });
    expect(graph.status).toBe(200);
    expect(graph.headers.get("cache-control")).toBe("no-store");
    const discovery = (await graph.json()) as {
      protocolVersion: number;
      codec: string;
      api: { entries: Array<{ name: string }> };
    };
    expect(discovery.protocolVersion).toBe(1);
    expect(discovery.codec).toBe("json");
    expect(discovery.api.entries.map((entry) => entry.name)).toEqual(["PublicGraph"]);

    const rejected = await fetch(`${baseUrl}/api/graph`, { method: "POST" });
    expect(rejected.status).toBe(405);
    expect(rejected.headers.get("allow")).toBe("GET");
  });

  it("returns 404 for every other route", async () => {
    const baseUrl = await startServer();
    const response = await fetch(`${baseUrl}/api/unknown`, { method: "POST" });

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "not found" });
    const root = await fetch(`${baseUrl}/`);
    expect(root.status).toBe(404);
    await expect(root.json()).resolves.toEqual({ error: "not found" });
  });

  it("lists live services sorted by name with their toDelete mark", async () => {
    const { baseUrl } = await startServicesServer({
      services: [
        serviceState("dozzle", { image: "amir20/dozzle:v8", replicas: 1 }),
        serviceState("old-site", { image: "nginx:1.27", replicas: 2 }),
        serviceState("caddy", { image: "caddy:2", replicas: 1 }),
      ],
      obsolete: ["old-site", "missing-service"],
    });

    const response = await fetch(`${baseUrl}/api/services`, { headers: authHeaders });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({
      services: [
        { name: "caddy", image: "caddy:2", replicas: 1, toDelete: false },
        { name: "dozzle", image: "amir20/dozzle:v8", replicas: 1, toDelete: false },
        { name: "old-site", image: "nginx:1.27", replicas: 2, toDelete: true },
      ],
    });
  });

  it("deletes a service manually and drops its obsolete mark", async () => {
    const { baseUrl, fake, obsolete } = await startServicesServer({
      services: [
        serviceState("caddy", { image: "caddy:2", replicas: 1 }),
        serviceState("old-site", { image: "nginx:1.27", replicas: 1 }),
      ],
      obsolete: ["old-site", "kept"],
    });

    const marked = await fetch(`${baseUrl}/api/services/old-site`, {
      method: "DELETE",
      headers: authHeaders,
    });
    expect(marked.status).toBe(200);
    await expect(marked.json()).resolves.toEqual({ name: "old-site", deleted: true });
    expect(fake.services.has("old-site")).toBe(false);
    expect(fake.removed).toEqual(["old-site"]);
    await expect(obsolete.read()).resolves.toEqual(["kept"]);

    // Deletion is explicit and never gated on toDelete.
    const unmarked = await fetch(`${baseUrl}/api/services/caddy`, {
      method: "DELETE",
      headers: authHeaders,
    });
    expect(unmarked.status).toBe(200);
    await expect(unmarked.json()).resolves.toEqual({ name: "caddy", deleted: true });
    expect(fake.services.has("caddy")).toBe(false);
    expect(fake.removed).toEqual(["old-site", "caddy"]);
  });

  it("returns 404 when deleting an unknown service without touching marks", async () => {
    const { baseUrl, fake, obsolete } = await startServicesServer({
      services: [serviceState("caddy", { image: "caddy:2", replicas: 1 })],
      obsolete: ["ghost"],
    });

    const response = await fetch(`${baseUrl}/api/services/ghost`, {
      method: "DELETE",
      headers: authHeaders,
    });
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({
      error: expect.stringContaining("not found"),
    });
    expect(fake.removed).toEqual([]);
    await expect(obsolete.read()).resolves.toEqual(["ghost"]);
  });

  it("requires the deployer bearer token for the services API", async () => {
    const { baseUrl, fake } = await startServicesServer({
      services: [serviceState("web", { image: "nginx", replicas: 1 })],
    });
    const requests: { path: string; method: string }[] = [
      { path: "/api/services", method: "GET" },
      { path: "/api/services/web", method: "DELETE" },
    ];
    const headers: Record<string, string>[] = [{}, { authorization: "Bearer wrong-token" }];

    for (const request of requests) {
      for (const header of headers) {
        const response = await fetch(`${baseUrl}${request.path}`, {
          method: request.method,
          headers: header,
        });
        expect(response.status).toBe(401);
        await expect(response.json()).resolves.toEqual({ error: "unauthorized" });
      }
    }
    expect(fake.services.has("web")).toBe(true);
    expect(fake.removed).toEqual([]);
  });

  it("returns 500 when the services provider fails", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const { baseUrl } = await startServicesServer({
        provider: {
          list: async () => {
            throw new Error("docker unavailable");
          },
          inspect: async () => null,
          remove: async () => null,
        },
      });

      const response = await fetch(`${baseUrl}/api/services`, { headers: authHeaders });
      expect(response.status).toBe(500);
      await expect(response.json()).resolves.toEqual({ error: "internal server error" });
    } finally {
      spy.mockRestore();
    }
  });

  it("requires the deployer bearer token for backup and schedule endpoints", async () => {
    const baseUrl = await startServer();
    const requests: { path: string; method: string; body?: string }[] = [
      { path: "/api/backups", method: "GET" },
      { path: "/api/backups/postgres", method: "GET" },
      { path: "/api/backups/postgres/backup", method: "PUT", body: "{}" },
      { path: "/api/backups/postgres/restore", method: "PUT", body: "{}" },
      { path: "/api/schedule", method: "GET" },
      { path: "/api/schedule", method: "DELETE" },
    ];
    const headers: Record<string, string>[] = [{}, { authorization: "Bearer wrong-token" }];

    for (const request of requests) {
      for (const header of headers) {
        const response = await fetch(`${baseUrl}${request.path}`, {
          method: request.method,
          headers: { "content-type": "application/json", ...header },
          ...(request.body === undefined ? {} : { body: request.body }),
        });
        expect(response.status).toBe(401);
        await expect(response.json()).resolves.toEqual({ error: "unauthorized" });
      }
    }
  });

  it("records and reads backup metadata and clears the schedule over REST", async () => {
    const baseUrl = await startServer();

    const initial = await fetch(`${baseUrl}/api/backups`, { headers: authHeaders });
    expect(initial.status).toBe(200);
    await expect(initial.json()).resolves.toEqual({ backups: [] });

    const recorded = await fetch(`${baseUrl}/api/backups/postgres/backup`, {
      method: "PUT",
      headers: { ...authHeaders, "content-type": "application/json" },
      body: JSON.stringify({
        at: "2026-02-01T00:00:00Z",
        label: "nightly",
        metadata: [{ name: "tool", value: "pg_dump" }],
      }),
    });
    expect(recorded.status).toBe(200);
    await expect(recorded.json()).resolves.toEqual({
      service: "postgres",
      lastBackup: {
        at: "2026-02-01T00:00:00.000Z",
        label: "nightly",
        metadata: [{ name: "tool", value: "pg_dump" }],
      },
      lastRestore: null,
    });

    const restored = await fetch(`${baseUrl}/api/backups/postgres/restore`, {
      method: "PUT",
      headers: { ...authHeaders, "content-type": "application/json" },
      body: JSON.stringify({ reference: "snapshot-1" }),
    });
    expect(restored.status).toBe(200);
    await expect(restored.json()).resolves.toMatchObject({
      service: "postgres",
      lastBackup: { label: "nightly" },
      lastRestore: { reference: "snapshot-1", metadata: [] },
    });

    const single = await fetch(`${baseUrl}/api/backups/postgres`, { headers: authHeaders });
    expect(single.status).toBe(200);
    await expect(single.json()).resolves.toMatchObject({ service: "postgres" });

    const missing = await fetch(`${baseUrl}/api/backups/ghost`, { headers: authHeaders });
    expect(missing.status).toBe(404);
    await expect(missing.json()).resolves.toEqual({
      error: 'backup state for service "ghost" not found',
    });

    const invalidService = await fetch(`${baseUrl}/api/backups/bad%20name/backup`, {
      method: "PUT",
      headers: { ...authHeaders, "content-type": "application/json" },
      body: "{}",
    });
    expect(invalidService.status).toBe(400);

    const invalidBody = await fetch(`${baseUrl}/api/backups/postgres/backup`, {
      method: "PUT",
      headers: { ...authHeaders, "content-type": "application/json" },
      body: JSON.stringify({ unknown: true }),
    });
    expect(invalidBody.status).toBe(400);
    await expect(invalidBody.json()).resolves.toMatchObject({
      error: expect.stringMatching(/unknown field/),
    });

    const schedule = await fetch(`${baseUrl}/api/schedule`, { headers: authHeaders });
    expect(schedule.status).toBe(200);
    await expect(schedule.json()).resolves.toEqual({ nextRun: null });

    const cleared = await fetch(`${baseUrl}/api/schedule`, {
      method: "DELETE",
      headers: authHeaders,
    });
    expect(cleared.status).toBe(200);
    await expect(cleared.json()).resolves.toEqual({ nextRun: null });
  });
});
