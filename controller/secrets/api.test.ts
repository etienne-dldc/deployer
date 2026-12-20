import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { SecretDeclarations } from "../../sdk/context.ts";
import type { Config } from "../config.ts";
import type { ApplyHandler } from "../server.ts";
import { createServer } from "../server.ts";
import { SecretsStore } from "./store.ts";

const success: ApplyHandler = async () => ({
  runId: "run-1",
  commit: "c0ffee",
  status: "success",
  logs: "hello\n",
});

const servers: ReturnType<typeof createServer>[] = [];
const directories: string[] = [];

async function setup() {
  const directory = await mkdtemp(join(tmpdir(), "deployer-secrets-api-"));
  directories.push(directory);
  const secretsDir = join(directory, "secrets");
  const config: Config = {
    port: 0,
    host: "127.0.0.1",
    publicToken: "test-token",
    rootDir: directory,
    socketPath: join(directory, "deployer.sock"),
    dockerSocket: "/var/run/docker.sock",
    runnerImage: "deployer-runner-base:dev",
    runTimeoutMs: 120_000,
  };
  const store = new SecretsStore(secretsDir);
  const baseUrl = await startServer(config, store);
  return { directory, secretsDir, config, store, baseUrl };
}

async function startServer(config: Config, store: SecretsStore): Promise<string> {
  const server = createServer(config, success, store);
  servers.push(server);

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}`;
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

const authHeaders = { authorization: "Bearer test-token", "content-type": "application/json" };

async function seed(baseUrl: string, store: SecretsStore, declarations: SecretDeclarations) {
  try {
    await store.ensure(declarations);
  } catch {
    // Some tests intentionally seed declarations with missing required values.
  }
  void baseUrl;
}

describe("/api/secrets", () => {
  it("requires the deployer bearer token on every endpoint", async () => {
    const { baseUrl } = await setup();
    const requests: RequestInit[] = [
      { method: "GET" },
      { method: "PUT", body: '{"value":"x"}' },
      { method: "DELETE" },
      { method: "POST" },
      { method: "PUT", body: '{"values":{"KEY":"x"}}' },
    ];
    const paths = [
      "/api/secrets",
      "/api/secrets/caddy/KEY",
      "/api/secrets/caddy/KEY",
      "/api/secrets/caddy/KEY/generate",
      "/api/secrets/caddy",
    ];

    for (let index = 0; index < paths.length; index += 1) {
      const response = await fetch(`${baseUrl}${paths[index]!}`, {
        ...requests[index]!,
        headers: { "content-type": "application/json" },
      });
      expect(response.status).toBe(401);
      await expect(response.json()).resolves.toEqual({ error: "unauthorized" });
    }
  });

  it("returns declarations, defaults, missing and undeclared with secrets hidden", async () => {
    const { baseUrl, store } = await setup();
    await store.ensure({
      legacy: { OLD: { secret: false, required: false } },
    });
    await store.setValue("legacy", "OLD", "kept");
    await seed(baseUrl, store, {
      caddy: {
        OVH_ENDPOINT: {
          description: "OVH API endpoint (ovh-eu, ovh-ca)",
          type: "string",
          secret: false,
          defaultValue: "ovh-eu",
        },
        OVH_APPLICATION_KEY: {
          description: "OVH API application key (for DNS-01 challenge)",
        },
        OPTIONAL: { required: false },
      },
    });

    const response = await fetch(`${baseUrl}/api/secrets`, { headers: authHeaders });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      groups: [
        {
          name: "caddy",
          variables: [
            {
              name: "OPTIONAL",
              type: "string",
              secret: true,
              required: false,
              generate: false,
              status: "missing",
            },
            {
              name: "OVH_APPLICATION_KEY",
              description: "OVH API application key (for DNS-01 challenge)",
              type: "string",
              secret: true,
              required: true,
              generate: false,
              status: "missing",
            },
            {
              name: "OVH_ENDPOINT",
              description: "OVH API endpoint (ovh-eu, ovh-ca)",
              type: "string",
              secret: false,
              required: true,
              generate: false,
              status: "default",
              value: "ovh-eu",
            },
          ],
        },
      ],
      missing: ["caddy/OVH_APPLICATION_KEY"],
      undeclared: ["legacy/OLD"],
    });
  });

  it("sets, reads, deletes and validates single values", async () => {
    const { baseUrl, store } = await setup();
    await seed(baseUrl, store, {
      caddy: {
        ENDPOINT: { description: "Endpoint", secret: false, defaultValue: "ovh-eu" },
        KEY: { description: "Secret key", required: false },
        COUNT: { secret: false, type: "number", required: false },
      },
    });

    const putKey = await fetch(`${baseUrl}/api/secrets/caddy/KEY`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({ value: "s3cret" }),
    });
    expect(putKey.status).toBe(200);
    const keyView = (await putKey.json()) as Record<string, unknown>;
    expect(keyView).toEqual({
      name: "KEY",
      description: "Secret key",
      type: "string",
      secret: true,
      required: false,
      generate: false,
      status: "set",
    });
    expect(keyView).not.toHaveProperty("value");

    const getAfterKey = await fetch(`${baseUrl}/api/secrets`, { headers: authHeaders });
    const bodyAfterKey = await getAfterKey.json();
    expect(JSON.stringify(bodyAfterKey)).not.toContain("s3cret");

    const putEndpoint = await fetch(`${baseUrl}/api/secrets/caddy/ENDPOINT`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({ value: "custom" }),
    });
    expect(putEndpoint.status).toBe(200);
    await expect(putEndpoint.json()).resolves.toMatchObject({
      name: "ENDPOINT",
      status: "set",
      value: "custom",
    });

    const getAfterEndpoint = await fetch(`${baseUrl}/api/secrets`, { headers: authHeaders });
    expect(JSON.stringify(await getAfterEndpoint.json())).toContain("custom");

    const deleteKey = await fetch(`${baseUrl}/api/secrets/caddy/KEY`, {
      method: "DELETE",
      headers: authHeaders,
    });
    expect(deleteKey.status).toBe(200);
    await expect(deleteKey.json()).resolves.toMatchObject({
      name: "KEY",
      status: "missing",
    });

    const deleteEndpoint = await fetch(`${baseUrl}/api/secrets/caddy/ENDPOINT`, {
      method: "DELETE",
      headers: authHeaders,
    });
    expect(deleteEndpoint.status).toBe(200);
    await expect(deleteEndpoint.json()).resolves.toMatchObject({
      name: "ENDPOINT",
      status: "default",
      value: "ovh-eu",
    });

    const unknownPut = await fetch(`${baseUrl}/api/secrets/caddy/UNKNOWN`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({ value: "x" }),
    });
    expect(unknownPut.status).toBe(404);
    await expect(unknownPut.json()).resolves.toMatchObject({ error: expect.any(String) });

    const unknownDelete = await fetch(`${baseUrl}/api/secrets/nope/KEY`, {
      method: "DELETE",
      headers: authHeaders,
    });
    expect(unknownDelete.status).toBe(404);

    const invalidBody = await fetch(`${baseUrl}/api/secrets/caddy/KEY`, {
      method: "PUT",
      headers: authHeaders,
      body: "{}",
    });
    expect(invalidBody.status).toBe(400);

    const invalidJson = await fetch(`${baseUrl}/api/secrets/caddy/KEY`, {
      method: "PUT",
      headers: authHeaders,
      body: "{",
    });
    expect(invalidJson.status).toBe(400);

    const invalidValue = await fetch(`${baseUrl}/api/secrets/caddy/COUNT`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({ value: "not-a-number" }),
    });
    expect(invalidValue.status).toBe(400);
    await expect(invalidValue.json()).resolves.toMatchObject({
      error: expect.stringMatching(/number/),
    });

    const nonStringValue = await fetch(`${baseUrl}/api/secrets/caddy/COUNT`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({ value: 4 }),
    });
    expect(nonStringValue.status).toBe(400);
  });

  it("handles bulk updates atomically and reloads from disk with a fresh store", async () => {
    const { baseUrl, config, secretsDir, store } = await setup();
    await store.ensure({
      app: {
        A: { secret: false, required: false },
        B: { type: "number", secret: false, required: false },
        GENERATED: { generate: true, length: 10 },
      },
    });

    const ok = await fetch(`${baseUrl}/api/secrets/app`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({ values: { A: "one", B: "2" } }),
    });
    expect(ok.status).toBe(200);
    const groupBody = (await ok.json()) as {
      name: string;
      variables: { name: string; status: string; value?: string }[];
    };
    expect(groupBody.name).toBe("app");
    expect(groupBody.variables.map((variable) => variable.name)).toEqual(["A", "B", "GENERATED"]);
    expect(groupBody.variables.find((variable) => variable.name === "A")).toMatchObject({
      status: "set",
      value: "one",
    });
    expect(groupBody.variables.find((variable) => variable.name === "B")).toMatchObject({
      status: "set",
      value: "2",
    });

    const beforeFailure = await store.view();
    const badValue = await fetch(`${baseUrl}/api/secrets/app`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({ values: { A: "changed", B: "not-a-number" } }),
    });
    expect(badValue.status).toBe(400);
    const unknownName = await fetch(`${baseUrl}/api/secrets/app`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({ values: { A: "changed", MISSING: "x" } }),
    });
    expect(unknownName.status).toBe(404);
    const unknownGroup = await fetch(`${baseUrl}/api/secrets/nope`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({ values: { A: "x" } }),
    });
    expect(unknownGroup.status).toBe(404);
    const invalidBulkBody = await fetch(`${baseUrl}/api/secrets/app`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({ values: [] }),
    });
    expect(invalidBulkBody.status).toBe(400);

    await expect(store.view()).resolves.toEqual(beforeFailure);

    const freshStore = new SecretsStore(secretsDir);
    const freshBaseUrl = await startServer(config, freshStore);
    const reloaded = await fetch(`${freshBaseUrl}/api/secrets`, { headers: authHeaders });
    expect(reloaded.status).toBe(200);
    const reloadedBody = (await reloaded.json()) as {
      groups: { name: string; variables: { name: string; value?: string; status: string }[] }[];
    };
    expect(
      reloadedBody.groups[0]?.variables.find((variable) => variable.name === "A"),
    ).toMatchObject({ status: "set", value: "one" });
    expect(
      reloadedBody.groups[0]?.variables.find((variable) => variable.name === "B"),
    ).toMatchObject({ status: "set", value: "2" });
  });

  it("generates only declared generate values", async () => {
    const { baseUrl, store } = await setup();
    const seeded = await store.ensure({
      app: {
        GEN: { secret: false, generate: true, length: 12 },
        FIXED: { secret: false, required: false },
      },
    });
    const initial = seeded.values.app?.GEN;

    const allowed = await fetch(`${baseUrl}/api/secrets/app/GEN/generate`, {
      method: "POST",
      headers: authHeaders,
    });
    expect(allowed.status).toBe(200);
    const allowedBody = (await allowed.json()) as {
      name: string;
      status: string;
      value?: string;
    };
    expect(allowedBody).toMatchObject({ name: "GEN", status: "set" });
    expect(allowedBody.value).toMatch(/^[A-Za-z0-9]{12}$/);
    expect(allowedBody.value).not.toBe(initial);

    const denied = await fetch(`${baseUrl}/api/secrets/app/FIXED/generate`, {
      method: "POST",
      headers: authHeaders,
    });
    expect(denied.status).toBe(400);
    await expect(denied.json()).resolves.toMatchObject({ error: expect.any(String) });

    const unknown = await fetch(`${baseUrl}/api/secrets/app/UNKNOWN/generate`, {
      method: "POST",
      headers: authHeaders,
    });
    expect(unknown.status).toBe(404);

    const view = await store.view();
    expect(view.groups[0]?.variables.find((variable) => variable.name === "GEN")).toMatchObject({
      status: "set",
      value: allowedBody.value,
    });
  });
});
