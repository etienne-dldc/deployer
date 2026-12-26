import { mkdtemp, readFile, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { SecretDeclarations } from "@dldc/deployer-sdk";
import { defaultEnvironmentIdentity, type Config } from "../config.ts";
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

async function seed(store: SecretsStore, declarations: SecretDeclarations) {
  try {
    await store.ensure(declarations);
  } catch {
    // Some tests intentionally seed declarations with missing required values.
  }
}

describe("/api/secrets", () => {
  it("requires the deployer bearer token on every endpoint", async () => {
    const { baseUrl } = await setup();
    const requests: { path: string; method: string; body?: string }[] = [
      { path: "/api/secrets", method: "GET" },
      { path: "/api/secrets/backup", method: "GET" },
      {
        path: "/api/secrets/restore",
        method: "POST",
        body: '{"version":1,"groups":{"caddy":{"KEY":"x"}}}',
      },
      { path: "/api/secrets/caddy/KEY", method: "PUT", body: '{"value":"x"}' },
      { path: "/api/secrets/caddy/KEY", method: "DELETE" },
      { path: "/api/secrets/undeclared/legacy/OLD", method: "DELETE" },
      { path: "/api/secrets/caddy/KEY/generate", method: "POST" },
      { path: "/api/secrets/caddy", method: "PUT", body: '{"values":{"KEY":"x"}}' },
    ];
    const authorizations = [undefined, "Bearer wrong-token"];

    for (const request of requests) {
      for (const authorization of authorizations) {
        const headers: Record<string, string> = { "content-type": "application/json" };
        if (authorization !== undefined) headers.authorization = authorization;
        const init: RequestInit = { method: request.method, headers };
        if (request.body !== undefined) init.body = request.body;

        const response = await fetch(`${baseUrl}${request.path}`, init);
        expect(response.status).toBe(401);
        await expect(response.json()).resolves.toEqual({ error: "unauthorized" });
      }
    }
  });

  it("returns declarations, defaults, missing and undeclared with secrets hidden", async () => {
    const { baseUrl, store } = await setup();
    await store.ensure({
      legacy: { OLD: { secret: false, required: false } },
    });
    await store.setValue("legacy", "OLD", "kept");
    await seed(store, {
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
    await seed(store, {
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

  it("permanently deletes undeclared stored values and validates targets", async () => {
    const { baseUrl, secretsDir, store } = await setup();
    await store.ensure({
      app: { DECLARED: { secret: false, required: false } },
      legacy: {
        DECLARED: { secret: false, required: false },
        OLD: { secret: false, required: false },
        OTHER: { secret: false, required: false },
      },
    });
    await store.setValue("app", "DECLARED", "declared-app");
    await store.setValue("legacy", "DECLARED", "declared-legacy");
    await store.setValue("legacy", "OLD", "undeclared-value");
    await store.setValue("legacy", "OTHER", "other-value");
    await store.ensure({
      app: { DECLARED: { secret: false, required: false } },
      legacy: { DECLARED: { secret: false, required: false } },
    });

    const deleted = await fetch(`${baseUrl}/api/secrets/undeclared/legacy/OLD`, {
      method: "DELETE",
      headers: authHeaders,
    });
    expect(deleted.status).toBe(200);
    const deletedText = await deleted.text();
    expect(JSON.parse(deletedText)).toEqual({
      group: "legacy",
      name: "OLD",
      deleted: true,
    });
    expect(deletedText).not.toContain("undeclared-value");

    const viewResponse = await fetch(`${baseUrl}/api/secrets`, { headers: authHeaders });
    const viewBody = (await viewResponse.json()) as { undeclared: string[] };
    expect(viewBody.undeclared).toEqual(["legacy/OTHER"]);

    const declaredAttempt = await fetch(`${baseUrl}/api/secrets/undeclared/legacy/DECLARED`, {
      method: "DELETE",
      headers: authHeaders,
    });
    expect(declaredAttempt.status).toBe(400);
    await expect(declaredAttempt.json()).resolves.toMatchObject({
      error: expect.stringMatching(/declared/),
    });

    const missingValue = await fetch(`${baseUrl}/api/secrets/undeclared/legacy/OLD`, {
      method: "DELETE",
      headers: authHeaders,
    });
    expect(missingValue.status).toBe(404);
    const missingName = await fetch(`${baseUrl}/api/secrets/undeclared/legacy/MISSING`, {
      method: "DELETE",
      headers: authHeaders,
    });
    expect(missingName.status).toBe(404);
    const invalidName = await fetch(`${baseUrl}/api/secrets/undeclared/legacy/bad-name`, {
      method: "DELETE",
      headers: authHeaders,
    });
    expect(invalidName.status).toBe(400);
    const invalidGroup = await fetch(`${baseUrl}/api/secrets/undeclared/bad%20group/OLD`, {
      method: "DELETE",
      headers: authHeaders,
    });
    expect(invalidGroup.status).toBe(400);

    await expect(new SecretsStore(secretsDir).backup()).resolves.toEqual({
      version: 1,
      groups: {
        app: { DECLARED: "declared-app" },
        legacy: { DECLARED: "declared-legacy", OTHER: "other-value" },
      },
    });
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

  it("exports a versioned backup including undeclared secrets and restores it as a merge", async () => {
    const source = await setup();
    const declarations: SecretDeclarations = {
      app: {
        SECRET: { description: "Secret", required: false },
        NUMBER: { type: "number", secret: false, required: false },
      },
      old: { KEPT: { secret: false, required: false } },
    };
    await source.store.ensure(declarations);
    await source.store.setValue("app", "SECRET", "plain-secret");
    await source.store.setValue("app", "NUMBER", "42");
    await source.store.setValue("old", "KEPT", "legacy-value");
    await source.store.ensure({
      app: {
        SECRET: { description: "Secret", required: false },
        NUMBER: { type: "number", secret: false, required: false },
      },
    });

    const publicView = await fetch(`${source.baseUrl}/api/secrets`, { headers: authHeaders });
    expect(JSON.stringify(await publicView.json())).not.toContain("plain-secret");

    const backupResponse = await fetch(`${source.baseUrl}/api/secrets/backup`, {
      headers: authHeaders,
    });
    expect(backupResponse.status).toBe(200);
    expect(backupResponse.headers.get("cache-control")).toBe("no-store");
    const backup = (await backupResponse.json()) as {
      version: number;
      groups: Record<string, Record<string, string>>;
    };
    expect(backup).toEqual({
      version: 1,
      groups: {
        app: { NUMBER: "42", SECRET: "plain-secret" },
        old: { KEPT: "legacy-value" },
      },
    });

    const target = await setup();
    await target.store.ensure({
      app: {
        SECRET: { description: "Secret", required: false },
        NUMBER: { type: "number", secret: false, required: false },
        EXTRA: { secret: false, required: false },
      },
    });
    await target.store.setValue("app", "EXTRA", "keep-me");

    const restoreResponse = await fetch(`${target.baseUrl}/api/secrets/restore`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify(backup),
    });
    expect(restoreResponse.status).toBe(200);
    expect(restoreResponse.headers.get("cache-control")).toBe("no-store");
    const restored = (await restoreResponse.json()) as {
      restored: { groups: number; variables: number };
      view: {
        groups: {
          name: string;
          variables: { name: string; status: string; value?: string }[];
        }[];
        missing: string[];
        undeclared: string[];
      };
    };
    expect(restored.restored).toEqual({ groups: 2, variables: 3 });
    expect(restored.view.undeclared).toEqual(["old/KEPT"]);
    expect(JSON.stringify(restored)).not.toContain("plain-secret");
    const appVariables = restored.view.groups.find((group) => group.name === "app")?.variables;
    expect(appVariables?.find((variable) => variable.name === "SECRET")).toMatchObject({
      status: "set",
    });
    expect(appVariables?.find((variable) => variable.name === "NUMBER")).toMatchObject({
      status: "set",
      value: "42",
    });
    expect(appVariables?.find((variable) => variable.name === "EXTRA")).toMatchObject({
      status: "set",
      value: "keep-me",
    });

    const expectedBackup = {
      version: 1,
      groups: {
        app: { EXTRA: "keep-me", NUMBER: "42", SECRET: "plain-secret" },
        old: { KEPT: "legacy-value" },
      },
    };
    const targetBackup = await fetch(`${target.baseUrl}/api/secrets/backup`, {
      headers: authHeaders,
    });
    await expect(targetBackup.json()).resolves.toEqual(expectedBackup);

    const reloaded = new SecretsStore(target.secretsDir);
    await expect(reloaded.backup()).resolves.toEqual(expectedBackup);
  });

  it("rejects invalid restore payloads atomically without partial writes", async () => {
    const { baseUrl, secretsDir, store } = await setup();
    await store.ensure({
      app: {
        SECRET: { secret: false, required: false },
        NUMBER: { type: "number", secret: false, required: false },
      },
      other: { COUNT: { type: "number", secret: false, required: false } },
    });
    await store.setValue("app", "SECRET", "before");
    await store.setValue("other", "COUNT", "7");

    const beforeBackup = await store.backup();
    const appFile = join(secretsDir, "app.env");
    const otherFile = join(secretsDir, "other.env");
    const beforeAppFile = await readFile(appFile, "utf8");
    const beforeOtherFile = await readFile(otherFile, "utf8");

    const invalidBodies = [
      "{",
      JSON.stringify([]),
      JSON.stringify({ version: 2, groups: { app: { SECRET: "after" } } }),
      JSON.stringify({ version: 1 }),
      JSON.stringify({ version: 1, groups: [] }),
      JSON.stringify({
        version: 1,
        groups: { app: { SECRET: "after" } },
        extra: true,
      }),
      JSON.stringify({
        version: 1,
        groups: {
          app: { SECRET: "after" },
          other: { COUNT: "not-a-number" },
        },
      }),
      JSON.stringify({ version: 1, groups: { "../escape": { SECRET: "after" } } }),
      JSON.stringify({ version: 1, groups: { app: { "BAD-NAME": "after" } } }),
      JSON.stringify({ version: 1, groups: { app: [] } }),
      JSON.stringify({ version: 1, groups: { app: { SECRET: 123 } } }),
      JSON.stringify({ version: 1, groups: { app: { SECRET: "line1\nline2" } } }),
    ];

    for (const body of invalidBodies) {
      const response = await fetch(`${baseUrl}/api/secrets/restore`, {
        method: "POST",
        headers: authHeaders,
        body,
      });
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({ error: expect.any(String) });
    }

    await expect(store.backup()).resolves.toEqual(beforeBackup);
    await expect(readFile(appFile, "utf8")).resolves.toBe(beforeAppFile);
    await expect(readFile(otherFile, "utf8")).resolves.toBe(beforeOtherFile);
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
