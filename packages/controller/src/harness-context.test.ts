import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SecretDeclarations, ServiceConfig } from "@dldc/deployer-sdk";
import { createHarness } from "./harness-context.ts";

interface Recorded {
  path: string[];
  args: unknown[];
}

const config: ServiceConfig = { image: "nginx", replicas: 1 };
const run = { id: "run-1" };

describe("createHarness", () => {
  let packageDir: string;

  beforeEach(async () => {
    packageDir = await mkdtemp(join(tmpdir(), "deployer-harness-"));
    await mkdir(join(packageDir, "assets"), { recursive: true });
    await writeFile(join(packageDir, "assets/note.txt"), "hello asset\n");
    await writeFile(join(packageDir, "assets/secret.env"), "TOKEN=1\n");
  });

  afterEach(async () => {
    await rm(packageDir, { recursive: true, force: true });
  });

  it("fetches the run and routes calls to the graph", async () => {
    const calls: Recorded[] = [];
    const harness = await createHarness({
      packageDir,
      call: async (path, args) => {
        calls.push({ path, args });
        if (path.join(".") === "Graph.meta.run") return run as never;
        if (path.join(".") === "Graph.service.inspect") return null as never;
        if (path.join(".") === "Graph.service.create") return { version: 1 } as never;
        if (path.join(".") === "Graph.network.ensure") return true as never;
        if (path.join(".") === "Graph.image.resolve") return "nginx@sha256:abc" as never;
        if (path.join(".") === "Graph.job.run") {
          return { exitCode: 0, output: "done\n" } as never;
        }
        if (path.join(".") === "Graph.secrets.ensure") {
          return {
            values: [
              { group: "caddy", name: "ENDPOINT", value: "ovh-eu" },
              { group: "caddy", name: "KEY", value: "generated-key" },
            ],
            generated: ["caddy/KEY"],
            undeclared: ["caddy/OLD"],
          } as never;
        }
        if (path.join(".") === "Graph.backup.list") return [] as never;
        if (path.join(".") === "Graph.backup.get") return null as never;
        if (path.join(".") === "Graph.backup.recordBackup") {
          return {
            service: "postgres",
            lastBackup: {
              at: "2026-02-01T00:00:00.000Z",
              metadata: [],
            },
            lastRestore: null,
          } as never;
        }
        if (path.join(".") === "Graph.backup.recordRestore") {
          return {
            service: "postgres",
            lastBackup: null,
            lastRestore: {
              at: "2026-02-02T00:00:00.000Z",
              metadata: [],
            },
          } as never;
        }
        if (path.join(".") === "Graph.schedule.current") return null as never;
        if (path.join(".") === "Graph.state.get") return '{"enabled":true}' as never;
        if (path.join(".") === "Graph.state.list") {
          return [{ key: "alpha", json: "[1,2]" }] as never;
        }
        if (path.join(".") === "Graph.state.delete") return true as never;
        if (path.join(".") === "Graph.storage.usage") {
          return {
            disk: { totalBytes: 100, usedBytes: 40, freeBytes: 60 },
            controllerDataBytes: 77,
            paths: [],
            volumes: [],
          } as never;
        }
        if (path.join(".") === "Graph.storage.prunePaths") {
          return {
            path: "/src/data/app",
            dryRun: true,
            removedCount: 0,
            keptCount: 1,
            reclaimedBytes: 0,
            removed: [],
            truncated: false,
          } as never;
        }
        if (path.join(".") === "Graph.storage.inspectVolume") {
          return {
            name: args[0],
            driver: "local",
            createdAt: null,
            labels: [],
            inUse: false,
            usedBy: [],
            totalBytes: 0,
            entries: [],
            truncated: false,
          } as never;
        }
        return null as never;
      },
    });

    expect(harness.context.run).toEqual({ id: "run-1" });

    await expect(harness.context.service.inspect("hello")).resolves.toBeNull();
    await expect(harness.context.service.create("hello", config)).resolves.toEqual({ version: 1 });
    await expect(harness.context.wait.serviceConverged("hello")).resolves.toBeUndefined();
    await expect(harness.context.service.setObsolete(["old"])).resolves.toBeNull();
    await expect(harness.context.network.ensure("apps")).resolves.toBe(true);
    await expect(harness.context.image.resolve("nginx:latest")).resolves.toBe("nginx@sha256:abc");
    const jobOptions = {
      image: "alpine:3.22",
      command: ["sh", "-c", "echo done"],
      env: [{ name: "TOKEN", value: "secret" }],
      networks: [{ name: "apps" }],
      mounts: [{ type: "bind" as const, source: "/src/data/app", target: "/data" }],
      timeoutMs: 5000,
    };
    await expect(harness.context.job.run(jobOptions)).resolves.toEqual({
      exitCode: 0,
      output: "done\n",
    });
    const registryCredentials = { username: "gh-user", password: "gh-token" };
    await expect(
      harness.context.registry.login("ghcr.io", registryCredentials),
    ).resolves.toBeNull();

    const declarations: SecretDeclarations = {
      caddy: {
        ENDPOINT: { description: "OVH endpoint", secret: false, defaultValue: "ovh-eu" },
        KEY: { generate: true },
      },
    };
    await expect(harness.context.secrets.ensure(declarations)).resolves.toEqual({
      values: {
        caddy: {
          ENDPOINT: "ovh-eu",
          KEY: "generated-key",
        },
      },
      generated: ["caddy/KEY"],
      undeclared: ["caddy/OLD"],
    });

    await expect(harness.context.backup.list()).resolves.toEqual([]);
    await expect(harness.context.backup.get("postgres")).resolves.toBeNull();
    await expect(harness.context.backup.recordBackup("postgres")).resolves.toMatchObject({
      service: "postgres",
      lastRestore: null,
    });
    await expect(
      harness.context.backup.recordRestore("postgres", { label: "restored" }),
    ).resolves.toMatchObject({ service: "postgres", lastBackup: null });
    await expect(harness.context.schedule.current()).resolves.toBeNull();
    await expect(
      harness.context.schedule.setNextRun({ at: "2026-03-01T00:00:00Z", reason: "nightly" }),
    ).resolves.toBeUndefined();
    await expect(harness.context.schedule.clearNextRun()).resolves.toBeUndefined();

    await expect(harness.context.state.get("app", "feature")).resolves.toEqual({ enabled: true });
    await expect(harness.context.state.list("app")).resolves.toEqual([
      { key: "alpha", value: [1, 2] },
    ]);
    await expect(
      harness.context.state.set("app", "feature", { enabled: true }),
    ).resolves.toBeUndefined();
    await expect(harness.context.state.delete("app", "feature")).resolves.toBe(true);

    await expect(harness.context.storage.usage()).resolves.toEqual({
      disk: { totalBytes: 100, usedBytes: 40, freeBytes: 60 },
      controllerDataBytes: 77,
      paths: [],
      volumes: [],
    });
    const pruneOptions = { path: "/src/data/app", keepNewest: 1, dryRun: true };
    await expect(harness.context.storage.prunePaths(pruneOptions)).resolves.toMatchObject({
      path: "/src/data/app",
      dryRun: true,
    });
    await expect(harness.context.storage.inspectVolume("scratch")).resolves.toMatchObject({
      name: "scratch",
      entries: [],
    });

    expect(calls.slice(1)).toEqual([
      { path: ["Graph", "service", "inspect"], args: ["hello"] },
      { path: ["Graph", "service", "create"], args: ["hello", config] },
      { path: ["Graph", "wait", "serviceConverged"], args: ["hello", {}] },
      { path: ["Graph", "service", "setObsolete"], args: [["old"]] },
      { path: ["Graph", "network", "ensure"], args: ["apps", {}] },
      { path: ["Graph", "image", "resolve"], args: ["nginx:latest"] },
      { path: ["Graph", "job", "run"], args: [jobOptions] },
      { path: ["Graph", "registry", "login"], args: ["ghcr.io", registryCredentials] },
      {
        path: ["Graph", "secrets", "ensure"],
        args: [
          [
            {
              group: "caddy",
              name: "ENDPOINT",
              declaration: {
                description: "OVH endpoint",
                secret: false,
                defaultValue: "ovh-eu",
              },
            },
            {
              group: "caddy",
              name: "KEY",
              declaration: { generate: true },
            },
          ],
        ],
      },
      { path: ["Graph", "backup", "list"], args: [] },
      { path: ["Graph", "backup", "get"], args: ["postgres"] },
      { path: ["Graph", "backup", "recordBackup"], args: ["postgres", {}] },
      {
        path: ["Graph", "backup", "recordRestore"],
        args: ["postgres", { label: "restored" }],
      },
      { path: ["Graph", "schedule", "current"], args: [] },
      {
        path: ["Graph", "schedule", "setNextRun"],
        args: [{ at: "2026-03-01T00:00:00Z", reason: "nightly" }],
      },
      { path: ["Graph", "schedule", "clearNextRun"], args: [] },
      { path: ["Graph", "state", "get"], args: ["app", "feature"] },
      { path: ["Graph", "state", "list"], args: ["app"] },
      {
        path: ["Graph", "state", "set"],
        args: ["app", "feature", '{"enabled":true}'],
      },
      { path: ["Graph", "state", "delete"], args: ["app", "feature"] },
      { path: ["Graph", "storage", "usage"], args: [{}] },
      { path: ["Graph", "storage", "prunePaths"], args: [pruneOptions] },
      { path: ["Graph", "storage", "inspectVolume"], args: ["scratch"] },
    ]);
  });

  it("validates generic state identifiers and JSON values before calling the graph", async () => {
    const calls: Recorded[] = [];
    const harness = await createHarness({
      packageDir,
      call: async (path, args) => {
        calls.push({ path, args });
        if (path.join(".") === "Graph.meta.run") return run as never;
        return null as never;
      },
    });

    await expect(harness.context.state.set("backup", "key", 1)).rejects.toThrow(/reserved/);
    await expect(harness.context.state.get("schedule", "key")).rejects.toThrow(/reserved/);
    await expect(harness.context.state.list("../escape")).rejects.toThrow(
      /invalid state namespace/,
    );
    await expect(harness.context.state.set("app", "../escape", 1)).rejects.toThrow(
      /invalid state key/,
    );
    await expect(harness.context.state.delete("app", "../escape")).rejects.toThrow(
      /invalid state key/,
    );
    await expect(harness.context.state.set("app", "key", undefined)).rejects.toThrow(/JSON value/);
    await expect(harness.context.state.set("app", "key", Number.NaN)).rejects.toThrow(
      /finite JSON numbers/,
    );

    expect(calls.slice(1)).toEqual([]);
  });

  it("passes network options through", async () => {
    const calls: Recorded[] = [];
    const harness = await createHarness({
      packageDir,
      call: async (path, args) => {
        calls.push({ path, args });
        if (path.join(".") === "Graph.meta.run") return run as never;
        return true as never;
      },
    });

    await expect(harness.context.network.ensure("apps", { attachable: true })).resolves.toBe(true);
    expect(calls.slice(1)).toEqual([
      { path: ["Graph", "network", "ensure"], args: ["apps", { attachable: true }] },
    ]);
  });

  it("queues log lines and flushes them after the deploy", async () => {
    const calls: Recorded[] = [];
    const harness = await createHarness({
      packageDir,
      call: async (path, args) => {
        calls.push({ path, args });
        if (path.join(".") === "Graph.meta.run") return run as never;
        return null as never;
      },
    });

    harness.context.log.info("created hello");
    harness.context.log.error("boom");

    await harness.flushLogs();

    expect(calls.filter((call) => call.path.join(".") === "Graph.meta.log")).toEqual([
      { path: ["Graph", "meta", "log"], args: ["info", "created hello"] },
      { path: ["Graph", "meta", "log"], args: ["error", "boom"] },
    ]);
  });

  it("reads and lists package assets", async () => {
    const harness = await createHarness({
      packageDir,
      call: async (path) => (path.join(".") === "Graph.meta.run" ? run : null) as never,
    });

    await expect(harness.context.readTextAsset("assets/note.txt")).resolves.toBe("hello asset\n");
    await expect(harness.context.readAsset("assets/note.txt")).resolves.toEqual(
      Buffer.from("hello asset\n"),
    );
    await expect(harness.context.listAssets("assets")).resolves.toEqual(["note.txt", "secret.env"]);
  });

  it("refuses asset paths outside the package", async () => {
    const harness = await createHarness({
      packageDir,
      call: async (path) => (path.join(".") === "Graph.meta.run" ? run : null) as never,
    });

    await expect(harness.context.readTextAsset("../outside.txt")).rejects.toThrow(
      /escapes the package/,
    );
  });

  it("compares configs the way the controller does", async () => {
    const harness = await createHarness({
      packageDir,
      call: async (path) => (path.join(".") === "Graph.meta.run" ? run : null) as never,
    });

    const reordered: ServiceConfig = {
      ...config,
      env: [
        { name: "B", value: "2" },
        { name: "A", value: "1" },
      ],
    };
    const desired: ServiceConfig = {
      ...config,
      env: [
        { name: "A", value: "1" },
        { name: "B", value: "2" },
      ],
    };

    expect(harness.context.equal(reordered, desired)).toBe(true);
    expect(harness.context.equal(config, { ...config, replicas: 2 })).toBe(false);
  });
});
