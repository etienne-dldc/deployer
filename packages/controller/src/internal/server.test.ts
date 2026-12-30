import { mkdtemp, rm } from "node:fs/promises";
import type { Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executeQuery, q } from "./client.ts";
import type {
  JobRunOptions,
  NetworkEnsureOptions,
  SecretDeclarationEntry,
  ServiceConfig,
  ServiceState,
  ServiceVersion,
  StoragePruneOptions,
  StoragePruneResult,
  StorageUsage,
  StorageUsageRequest,
  StorageVolumeInspection,
} from "@dldc/deployer-sdk";
import { PROTOCOL_VERSION } from "./protocol.ts";
import { BackupStore } from "../backup/store.ts";
import { createDockerAuthStore, type DockerAuthStore } from "../docker/auth.ts";
import type { ImageManager } from "../docker/images.ts";
import type { JobManager, JobRunContext } from "../docker/jobs.ts";
import type { NetworkManager } from "../docker/networks.ts";
import type { ServiceManager } from "../docker/services.ts";
import { ScheduleStore } from "../schedule/store.ts";
import { SecretsStore } from "../secrets/store.ts";
import { ObsoleteStore } from "../service/obsolete.ts";
import { StateStore } from "../state/store.ts";
import type { StorageApi } from "../storage/service.ts";
import { createDeployerEngine } from "./engine.ts";
import { createInternalServer } from "./server.ts";
import { RunTokenStore } from "./tokens.ts";

class FakeServices implements ServiceManager {
  readonly services = new Map<string, ServiceState>();

  async inspect(name: string): Promise<ServiceState | null> {
    return this.services.get(name) ?? null;
  }

  async list(): Promise<ServiceState[]> {
    return [...this.services.values()];
  }

  async create(name: string, config: ServiceConfig): Promise<ServiceVersion> {
    if (this.services.has(name)) throw new Error(`service "${name}" already exists`);
    this.services.set(name, { name, config, version: 1 });
    return { version: 1 };
  }

  async update(name: string, config: ServiceConfig, version: number): Promise<ServiceVersion> {
    const live = this.services.get(name);
    if (!live) throw new Error(`service "${name}" does not exist`);
    if (live.version !== version) throw new Error("out of sequence");
    const next = live.version + 1;
    this.services.set(name, { name, config, version: next });
    return { version: next };
  }

  async remove(name: string): Promise<null> {
    this.services.delete(name);
    return null;
  }

  async serviceConverged(): Promise<null> {
    return null;
  }
}

class FakeNetworks implements NetworkManager {
  readonly calls: { name: string; options: NetworkEnsureOptions | undefined }[] = [];
  created = true;

  async ensure(name: string, options?: NetworkEnsureOptions): Promise<boolean> {
    this.calls.push({ name, options });
    return this.created;
  }
}

class FakeImages implements ImageManager {
  readonly refs: string[] = [];

  async resolve(ref: string): Promise<string> {
    this.refs.push(ref);
    return "nginx@sha256:abc";
  }

  async pruneUnused() {
    return {
      scanned: 0,
      removed: 0,
      protected: 0,
      skippedRecent: 0,
      failed: 0,
      errors: [],
    };
  }
}

class FakeJobs implements JobManager {
  readonly calls: { options: JobRunOptions; runId: string }[] = [];
  result = { exitCode: 0, output: "job output\n" };

  async run(options: JobRunOptions, context: JobRunContext) {
    this.calls.push({ options, runId: context.runId });
    context.log("info", "from job");
    return this.result;
  }
}

class FakeStorage implements StorageApi {
  readonly usageCalls: (StorageUsageRequest | undefined)[] = [];
  readonly pruneCalls: StoragePruneOptions[] = [];
  readonly inspectCalls: string[] = [];
  usageResult: StorageUsage = {
    disk: { totalBytes: 1000, usedBytes: 400, freeBytes: 600 },
    controllerDataBytes: 321,
    paths: [],
    volumes: [],
  };
  pruneResult: StoragePruneResult = {
    path: "/src/data/app",
    dryRun: true,
    removedCount: 0,
    keptCount: 0,
    reclaimedBytes: 0,
    removed: [],
    truncated: false,
  };
  inspectResult: StorageVolumeInspection = {
    name: "scratch",
    driver: "local",
    createdAt: null,
    labels: [],
    inUse: false,
    usedBy: [],
    totalBytes: 0,
    entries: [],
    truncated: false,
  };

  async usage(request?: StorageUsageRequest): Promise<StorageUsage> {
    this.usageCalls.push(request);
    return this.usageResult;
  }

  async prunePaths(options: StoragePruneOptions): Promise<StoragePruneResult> {
    this.pruneCalls.push(options);
    return { ...this.pruneResult, path: options.path, dryRun: options.dryRun === true };
  }

  async inspectVolume(name: string): Promise<StorageVolumeInspection> {
    this.inspectCalls.push(name);
    return { ...this.inspectResult, name };
  }
}

const hello: ServiceConfig = {
  image: "traefik/whoami:v1.10",
  replicas: 1,
  env: [{ name: "WHOAMI_NAME", value: "hello" }],
  ports: [{ target: 80, published: 8081 }],
};

describe("internal socket", () => {
  let directory: string;
  let socketPath: string;
  let server: Server;
  let tokens: RunTokenStore;
  let services: FakeServices;
  let secrets: SecretsStore;
  let obsolete: ObsoleteStore;
  let backups: BackupStore;
  let schedule: ScheduleStore;
  let state: StateStore;
  let networks: FakeNetworks;
  let images: FakeImages;
  let jobs: FakeJobs;
  let storage: FakeStorage;
  let dockerAuth: DockerAuthStore;
  let token: string;
  let options: { socket: string; token: string };

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "deployer-internal-"));
    socketPath = join(directory, "deployer.sock");

    services = new FakeServices();
    secrets = new SecretsStore(join(directory, "secrets"));
    obsolete = new ObsoleteStore(directory);
    backups = new BackupStore(directory);
    schedule = new ScheduleStore(directory);
    state = new StateStore(directory);
    networks = new FakeNetworks();
    images = new FakeImages();
    jobs = new FakeJobs();
    storage = new FakeStorage();
    dockerAuth = createDockerAuthStore(join(directory, "docker-config.json"));
    tokens = new RunTokenStore();
    token = tokens.mint({ id: "run-1", commit: "c0ffee", log: vi.fn() });
    options = { socket: socketPath, token };

    const { engine } = createDeployerEngine(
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
    );
    server = await createInternalServer({ socketPath, tokens, engine });
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  });

  it("answers meta.version and meta.run", async () => {
    await expect(executeQuery(q.Graph.meta.version(), options)).resolves.toBe(PROTOCOL_VERSION);
    await expect(executeQuery(q.Graph.meta.run(), options)).resolves.toEqual({
      id: "run-1",
    });
  });

  it("creates, inspects and updates a service", async () => {
    await expect(executeQuery(q.Graph.service.inspect("hello"), options)).resolves.toBeNull();
    await expect(executeQuery(q.Graph.service.create("hello", hello), options)).resolves.toEqual({
      version: 1,
    });

    const live = await executeQuery(q.Graph.service.inspect("hello"), options);
    expect(live).toEqual({ name: "hello", config: hello, version: 1 });
    await expect(executeQuery(q.Graph.service.list(), options)).resolves.toEqual([live]);

    await expect(
      executeQuery(
        q.Graph.service.update("hello", { ...hello, replicas: 2 }, { version: 1 }),
        options,
      ),
    ).resolves.toEqual({ version: 2 });

    await expect(
      executeQuery(q.Graph.wait.serviceConverged("hello", {}), options),
    ).resolves.toBeNull();
  });

  it("stages setObsolete under the current run id, last call wins", async () => {
    await expect(
      executeQuery(q.Graph.service.setObsolete(["old-site", "old-site", "another"]), options),
    ).resolves.toBeNull();
    expect(obsolete.pending("run-1")).toEqual(["another", "old-site"]);

    await expect(executeQuery(q.Graph.service.setObsolete(["last"]), options)).resolves.toBeNull();
    expect(obsolete.pending("run-1")).toEqual(["last"]);
    await expect(obsolete.read()).resolves.toEqual([]);
  });

  it("rejects invalid setObsolete names over the graph", async () => {
    await expect(executeQuery(q.Graph.service.setObsolete([""]), options)).rejects.toThrow(
      /non-empty/,
    );
    await expect(executeQuery(q.Graph.service.setObsolete(["bad name"]), options)).rejects.toThrow(
      /invalid obsolete service name/,
    );
    await expect(
      executeQuery(q.Graph.service.setObsolete([42] as unknown as string[]), options),
    ).rejects.toThrow();
    expect(obsolete.pending("run-1")).toBeUndefined();
  });

  it("ensures networks and resolves images through the graph", async () => {
    await expect(executeQuery(q.Graph.network.ensure("apps", {}), options)).resolves.toBe(true);
    await expect(
      executeQuery(q.Graph.network.ensure("otel", { attachable: true }), options),
    ).resolves.toBe(true);
    expect(networks.calls).toEqual([
      { name: "apps", options: {} },
      { name: "otel", options: { attachable: true } },
    ]);

    await expect(executeQuery(q.Graph.image.resolve("nginx:latest"), options)).resolves.toBe(
      "nginx@sha256:abc",
    );
    expect(images.refs).toEqual(["nginx:latest"]);
  });

  it("registers runtime registry credentials through the graph", async () => {
    await expect(
      executeQuery(
        q.Graph.registry.login("https://ghcr.io/", {
          username: "runtime-user",
          password: "runtime-secret",
        }),
        options,
      ),
    ).resolves.toBeNull();

    expect(dockerAuth.authForImage("ghcr.io/team/app:latest")).toEqual({
      username: "runtime-user",
      password: "runtime-secret",
      serveraddress: "https://ghcr.io/",
    });

    const secret = "do-not-leak-identity-token";
    await expect(
      executeQuery(
        q.Graph.registry.login("registry.example.com", {
          identityToken: secret,
        }),
        options,
      ),
    ).resolves.toBeNull();
    expect(dockerAuth.authForImage("registry.example.com/team/app")).toMatchObject({
      identitytoken: secret,
      serveraddress: "registry.example.com",
    });

    await expect(
      executeQuery(q.Graph.registry.login(" ", { username: "u", password: "p" }), options),
    ).rejects.toThrow(/server address/);
  });

  it("round-trips secrets declarations and snapshot through the graph", async () => {
    const entries: SecretDeclarationEntry[] = [
      {
        group: "caddy",
        name: "OVH_ENDPOINT",
        declaration: {
          description: "OVH API endpoint",
          secret: false,
          defaultValue: "ovh-eu",
        },
      },
      {
        group: "caddy",
        name: "GENERATED",
        declaration: { generate: true, length: 12 },
      },
    ];

    const first = await executeQuery(q.Graph.secrets.ensure(entries), options);
    expect(first.generated).toEqual(["caddy/GENERATED"]);
    expect(first.undeclared).toEqual([]);
    expect(first.values.map((entry) => [entry.group, entry.name])).toEqual([
      ["caddy", "GENERATED"],
      ["caddy", "OVH_ENDPOINT"],
    ]);
    const generated = first.values.find((entry) => entry.name === "GENERATED")?.value;
    expect(generated).toMatch(/^[A-Za-z0-9]{12}$/);
    expect(first.values.find((entry) => entry.name === "OVH_ENDPOINT")?.value).toBe("ovh-eu");

    const second = await executeQuery(q.Graph.secrets.ensure(entries), options);
    expect(second.generated).toEqual([]);
    expect(second.values.find((entry) => entry.name === "GENERATED")?.value).toBe(generated);
  });

  it("rejects missing required and duplicate declarations over the graph", async () => {
    const missing: SecretDeclarationEntry[] = [
      {
        group: "caddy",
        name: "OVH_APPLICATION_KEY",
        declaration: { description: "OVH API application key (for DNS-01 challenge)" },
      },
      { group: "caddy", name: "OVH_APPLICATION_SECRET", declaration: {} },
    ];

    await expect(executeQuery(q.Graph.secrets.ensure(missing), options)).rejects.toThrow(
      /missing required secrets \(2\):[\s\S]*caddy\/OVH_APPLICATION_KEY   OVH API application key \(for DNS-01 challenge\)[\s\S]*caddy\/OVH_APPLICATION_SECRET[\s\S]*Set them with: PUT \/api\/secrets\/<group>\/<NAME>/,
    );

    const duplicate: SecretDeclarationEntry[] = [
      { group: "caddy", name: "KEY", declaration: {} },
      { group: "caddy", name: "KEY", declaration: {} },
    ];
    await expect(executeQuery(q.Graph.secrets.ensure(duplicate), options)).rejects.toThrow(
      /duplicate secret declaration for caddy\/KEY/,
    );
  });

  it("records and reads service backup metadata through the graph", async () => {
    await expect(executeQuery(q.Graph.backup.list(), options)).resolves.toEqual([]);
    await expect(executeQuery(q.Graph.backup.get("postgres"), options)).resolves.toBeNull();

    const recorded = await executeQuery(
      q.Graph.backup.recordBackup("postgres", {
        at: "2026-02-01T10:00:00+01:00",
        label: "nightly",
        reference: "s3://backups/postgres-2026-02-01.dump",
        metadata: [
          { name: "sizeBytes", value: "1024" },
          { name: "tool", value: "pg_dump" },
        ],
      }),
      options,
    );
    expect(recorded).toEqual({
      service: "postgres",
      lastBackup: {
        at: "2026-02-01T09:00:00.000Z",
        label: "nightly",
        reference: "s3://backups/postgres-2026-02-01.dump",
        metadata: [
          { name: "sizeBytes", value: "1024" },
          { name: "tool", value: "pg_dump" },
        ],
        recordedByRunId: "run-1",
      },
      lastRestore: null,
    });

    const restored = await executeQuery(
      q.Graph.backup.recordRestore("postgres", { label: "restored nightly" }),
      options,
    );
    expect(restored.lastBackup).toEqual(recorded.lastBackup);
    expect(restored.lastRestore).toMatchObject({
      label: "restored nightly",
      metadata: [],
      recordedByRunId: "run-1",
    });
    await expect(executeQuery(q.Graph.backup.list(), options)).resolves.toEqual([restored]);
    await expect(executeQuery(q.Graph.backup.get("postgres"), options)).resolves.toEqual(restored);
  });

  it("validates backup metadata and schedule declarations through the graph", async () => {
    await expect(
      executeQuery(q.Graph.backup.recordBackup("bad name", {}), options),
    ).rejects.toThrow(/invalid service name/);
    await expect(
      executeQuery(
        q.Graph.backup.recordBackup("postgres", {
          metadata: [
            { name: "a", value: "1" },
            { name: "a", value: "2" },
          ],
        }),
        options,
      ),
    ).rejects.toThrow(/duplicate/);
    await expect(
      executeQuery(q.Graph.backup.recordBackup("postgres", { at: "not-a-date" }), options),
    ).rejects.toThrow(/ISO-8601/);

    await expect(executeQuery(q.Graph.schedule.current(), options)).resolves.toBeNull();
    await expect(
      executeQuery(
        q.Graph.schedule.setNextRun({ at: "2026-03-01T00:00:00Z", reason: "nightly" }),
        options,
      ),
    ).resolves.toBeNull();
    expect(schedule.pending("run-1")).toMatchObject({
      at: "2026-03-01T00:00:00.000Z",
      reason: "nightly",
      declaredByRunId: "run-1",
    });
    await expect(executeQuery(q.Graph.schedule.current(), options)).resolves.toBeNull();

    await expect(
      executeQuery(q.Graph.schedule.setNextRun({ at: "soon" }), options),
    ).rejects.toThrow(/ISO-8601/);
    await expect(executeQuery(q.Graph.schedule.clearNextRun(), options)).resolves.toBeNull();
    expect(schedule.pending("run-1")).toBeNull();
  });

  it("round-trips generic namespaced state through the graph", async () => {
    await expect(executeQuery(q.Graph.state.get("app", "settings"), options)).resolves.toBeNull();
    await expect(executeQuery(q.Graph.state.list("app"), options)).resolves.toEqual([]);

    await expect(
      executeQuery(q.Graph.state.set("app", "settings", '{"enabled":true}'), options),
    ).resolves.toBeNull();
    await expect(
      executeQuery(q.Graph.state.set("other", "settings", '"different"'), options),
    ).resolves.toBeNull();

    await expect(executeQuery(q.Graph.state.get("app", "settings"), options)).resolves.toBe(
      '{"enabled":true}',
    );
    await expect(executeQuery(q.Graph.state.list("app"), options)).resolves.toEqual([
      { key: "settings", json: '{"enabled":true}' },
    ]);
    await expect(executeQuery(q.Graph.state.list("other"), options)).resolves.toEqual([
      { key: "settings", json: '"different"' },
    ]);

    const fresh = await state.get("app", "settings");
    expect(fresh).toEqual({ enabled: true });

    await expect(executeQuery(q.Graph.state.set("app", "bad", "{"), options)).rejects.toThrow(
      /valid JSON/,
    );
    await expect(executeQuery(q.Graph.state.set("backup", "key", "1"), options)).rejects.toThrow(
      /reserved/,
    );
    await expect(executeQuery(q.Graph.state.set("schedule", "key", "1"), options)).rejects.toThrow(
      /reserved/,
    );
    await expect(executeQuery(q.Graph.state.set("../escape", "key", "1"), options)).rejects.toThrow(
      /invalid state namespace/,
    );
    await expect(executeQuery(q.Graph.state.get("app", "../escape"), options)).rejects.toThrow(
      /invalid state key/,
    );

    await expect(executeQuery(q.Graph.state.delete("app", "settings"), options)).resolves.toBe(
      true,
    );
    await expect(executeQuery(q.Graph.state.delete("app", "settings"), options)).resolves.toBe(
      false,
    );
    await expect(executeQuery(q.Graph.state.get("app", "settings"), options)).resolves.toBeNull();
    await expect(executeQuery(q.Graph.state.get("other", "settings"), options)).resolves.toBe(
      '"different"',
    );
  });

  it("rejects a stale version", async () => {
    await executeQuery(q.Graph.service.create("hello", hello), options);
    await executeQuery(q.Graph.service.update("hello", hello, { version: 1 }), options);

    await expect(
      executeQuery(q.Graph.service.update("hello", hello, { version: 1 }), options),
    ).rejects.toThrow("out of sequence");
  });

  it("routes job.run with the current run identity", async () => {
    const log = vi.fn();
    const jobToken = tokens.mint({ id: "run-2", commit: "beef", log });
    const jobOptions = { socket: socketPath, token: jobToken };
    const input: JobRunOptions = {
      image: "alpine:3.22",
      command: ["echo", "hello"],
      env: [{ name: "TOKEN", value: "secret" }],
      networks: [{ name: "apps" }],
      mounts: [{ type: "bind", source: "/src/data/app", target: "/data", readOnly: true }],
      timeoutMs: 5000,
    };

    await expect(executeQuery(q.Graph.job.run(input), jobOptions)).resolves.toEqual({
      exitCode: 0,
      output: "job output\n",
    });
    expect(jobs.calls).toEqual([{ options: input, runId: "run-2" }]);
    expect(log).toHaveBeenCalledWith("info", "from job");
  });

  it("measures storage and prunes paths through the graph", async () => {
    const request = { paths: ["/src/data/app"], volumes: ["pgdata"] };
    const usage = await executeQuery(q.Graph.storage.usage(request), options);
    expect(usage).toEqual(storage.usageResult);
    expect(usage.controllerDataBytes).toBe(321);
    expect(storage.usageCalls).toEqual([request]);

    const pruneOptions = { path: "/src/data/app", keepNewest: 2, dryRun: true };
    await expect(executeQuery(q.Graph.storage.prunePaths(pruneOptions), options)).resolves.toEqual({
      path: "/src/data/app",
      dryRun: true,
      removedCount: 0,
      keptCount: 0,
      reclaimedBytes: 0,
      removed: [],
      truncated: false,
    });
    expect(storage.pruneCalls).toEqual([pruneOptions]);

    await expect(executeQuery(q.Graph.storage.inspectVolume("scratch"), options)).resolves.toEqual({
      ...storage.inspectResult,
      name: "scratch",
    });
    expect(storage.inspectCalls).toEqual(["scratch"]);
  });

  it("reports a clear error when storage is not configured", async () => {
    const otherSocket = join(directory, "no-storage.sock");
    const otherServer = await createInternalServer({
      socketPath: otherSocket,
      tokens,
      engine: createDeployerEngine(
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
      ).engine,
    });
    try {
      await expect(
        executeQuery(q.Graph.storage.usage({}), { socket: otherSocket, token }),
      ).rejects.toThrow(/storage API is not configured/);
      await expect(
        executeQuery(q.Graph.storage.inspectVolume("scratch"), { socket: otherSocket, token }),
      ).rejects.toThrow(/storage API is not configured/);
    } finally {
      await new Promise<void>((resolve) => otherServer.close(() => resolve()));
    }
  });

  it("validates arguments against the graph", async () => {
    await expect(
      executeQuery(q.Graph.service.inspect(42 as unknown as string), options),
    ).rejects.toThrow(/inspect|invalid|expected|string/i);
  });

  it("rejects unknown and revoked tokens", async () => {
    await expect(
      executeQuery(q.Graph.meta.version(), { socket: socketPath, token: "not-a-token" }),
    ).rejects.toThrow(/Unauthorized/);

    tokens.revoke(token);
    await expect(executeQuery(q.Graph.meta.version(), options)).rejects.toThrow(/Unauthorized/);
  });

  it("routes meta.log to the run's log sink", async () => {
    const log = vi.fn();
    const logToken = tokens.mint({ id: "run-2", commit: "beef", log });
    const logOptions = { socket: socketPath, token: logToken };

    await expect(
      executeQuery(q.Graph.meta.log("info", "created hello"), logOptions),
    ).resolves.toBeNull();
    expect(log).toHaveBeenCalledWith("info", "created hello");
  });

  it("refuses to bind a socket another controller is serving", async () => {
    const { engine } = createDeployerEngine(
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
    );

    await expect(createInternalServer({ socketPath, tokens, engine })).rejects.toThrow(
      /already listening/,
    );
  });
});
