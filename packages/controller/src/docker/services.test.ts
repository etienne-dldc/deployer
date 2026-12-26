import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type Docker from "dockerode";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ServiceConfig } from "@dldc/deployer-sdk";
import { ServiceFileStore, serviceFileHostName } from "../service/files.ts";
import { toSwarm } from "../service/spec.ts";
import { createServiceManager, ServiceVersionConflictError } from "./services.ts";

const config: ServiceConfig = { image: "nginx", replicas: 1 };
const RUNNER_IMAGE = "deployer-runner-base:test";
const managerOptions = { runnerImage: RUNNER_IMAGE };

function dockerError(statusCode: number, message: string): Error {
  return Object.assign(new Error(message), { statusCode, json: { message } });
}

interface FakeExecResult {
  exitCode?: number | null;
  output?: string | Buffer;
}

interface FakeOptions {
  inspect?: () => unknown;
  update?: () => unknown;
  remove?: () => unknown;
  create?: () => unknown;
  listServices?: () => unknown[];
  listNetworks?: () => unknown[];
  tasks?: unknown[];
  onCreate?: (options: unknown, auth?: unknown) => unknown;
  onUpdate?: (options: unknown, auth?: unknown) => unknown;
  onExec?: (containerId: string, options: unknown) => void;
  exec?: (containerId: string, options: unknown) => FakeExecResult;
  createContainer?: (options: unknown) => unknown;
  onContainerStart?: () => unknown;
  waitContainer?: () => { StatusCode?: number } | undefined;
  onContainerRemove?: (options: unknown) => unknown;
}

function fakeDocker(options: FakeOptions = {}): Docker {
  const defaultSpec = {
    TaskTemplate: { ContainerSpec: { Image: "nginx" } },
    Mode: { Replicated: { Replicas: 1 } },
  };
  const docker = {
    getService: () => ({
      inspect: async () => {
        if (options.inspect) return await options.inspect();
        return { Spec: defaultSpec, Version: { Index: 3 } };
      },
      update: async (...args: unknown[]) => {
        const [auth, updateOptions] = args.length >= 2 ? [args[0], args[1]] : [undefined, args[0]];
        await options.onUpdate?.(updateOptions, auth);
        return options.update ? await options.update() : {};
      },
      remove: async () => (options.remove ? await options.remove() : {}),
    }),
    createService: async (...args: unknown[]) => {
      const [auth, createOptions] = args.length >= 2 ? [args[0], args[1]] : [undefined, args[0]];
      await options.onCreate?.(createOptions, auth);
      return options.create ? await options.create() : {};
    },
    createContainer: async (createOptions: unknown) => {
      await options.createContainer?.(createOptions);
      return {
        start: async () => {
          await options.onContainerStart?.();
          return {};
        },
        wait: async () => {
          const result = options.waitContainer?.();
          return result ?? { StatusCode: 0 };
        },
        remove: async (removeOptions: unknown) => {
          await options.onContainerRemove?.(removeOptions);
          return {};
        },
      };
    },
    listServices: async () => options.listServices?.() ?? [],
    listNetworks: async () => options.listNetworks?.() ?? [],
    listTasks: async () => options.tasks ?? [],
    getContainer: (containerId: string) => ({
      exec: async (execOptions: unknown) => {
        options.onExec?.(containerId, execOptions);
        const result = options.exec?.(containerId, execOptions) ?? {};
        return {
          start: async () => {
            const output = result.output ?? "";
            const chunks = Array.isArray(output)
              ? output
              : [Buffer.isBuffer(output) ? output : Buffer.from(output)];
            return Readable.from(chunks);
          },
          inspect: async () => ({ ExitCode: result.exitCode ?? 0 }),
        };
      },
    }),
  };

  return docker as unknown as Docker;
}

function runningTask(containerId: string) {
  return { Status: { State: "running", ContainerStatus: { ContainerID: containerId } } };
}

describe("createServiceManager", () => {
  let rootDir: string;

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), "deployer-services-"));
  });

  afterEach(async () => {
    await rm(rootDir, { recursive: true, force: true });
  });

  it("returns null when the service is missing", async () => {
    const manager = createServiceManager(
      fakeDocker({
        inspect: () => {
          throw dockerError(404, "service web not found");
        },
      }),
      rootDir,
      managerOptions,
    );

    await expect(manager.inspect("web")).resolves.toBeNull();
  });

  it("returns the live config and version", async () => {
    const manager = createServiceManager(
      fakeDocker({
        inspect: () => ({
          Spec: {
            TaskTemplate: { ContainerSpec: { Image: "nginx" } },
            Mode: { Replicated: { Replicas: 2 } },
          },
          Version: { Index: 12 },
        }),
      }),
      rootDir,
      managerOptions,
    );

    await expect(manager.inspect("web")).resolves.toEqual({
      name: "web",
      config: { image: "nginx", replicas: 2 },
      version: 12,
    });
    await expect(stat(join(rootDir, "services"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("uses the spec name when listing services", async () => {
    const manager = createServiceManager(
      fakeDocker({
        listServices: () => [
          {
            Spec: {
              Name: "api",
              TaskTemplate: { ContainerSpec: { Image: "nginx" } },
              Mode: { Replicated: { Replicas: 1 } },
            },
            Version: { Index: 5 },
          },
        ],
      }),
      rootDir,
      managerOptions,
    );

    await expect(manager.list()).resolves.toEqual([
      {
        name: "api",
        config: { image: "nginx", replicas: 1 },
        version: 5,
      },
    ]);
    await expect(stat(join(rootDir, "services"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("canonicalizes live Swarm network IDs to names and preserves aliases and unknown IDs", async () => {
    const APPS_ID = "va7vm7hc76x9od0gm8lqk78be";
    const DEPLOYER_API_ID = "lppoowsn9v6cqotapfx83ibgs";
    let listNetworksCalls = 0;
    const spec = {
      TaskTemplate: {
        ContainerSpec: { Image: "caddy" },
        Networks: [
          { Target: APPS_ID, Aliases: ["caddy", "www"] },
          { Target: DEPLOYER_API_ID },
          { Target: "unknown-network-id", Aliases: ["legacy"] },
        ],
      },
      Mode: { Replicated: { Replicas: 1 } },
    };
    const manager = createServiceManager(
      fakeDocker({
        listNetworks: () => {
          listNetworksCalls += 1;
          return [
            { Id: APPS_ID, Name: "apps" },
            { Id: DEPLOYER_API_ID, Name: "deployer-api" },
            { Id: "unrelated-id", Name: "unrelated" },
          ];
        },
        inspect: () => ({ Spec: spec, Version: { Index: 7 } }),
        listServices: () => [
          { Spec: { Name: "caddy", ...spec }, Version: { Index: 7 } },
          { Spec: { Name: "other", ...spec }, Version: { Index: 2 } },
        ],
      }),
      rootDir,
      managerOptions,
    );

    const expectedConfig: ServiceConfig = {
      image: "caddy",
      replicas: 1,
      networks: [
        { name: "apps", aliases: ["caddy", "www"] },
        { name: "deployer-api" },
        { name: "unknown-network-id", aliases: ["legacy"] },
      ],
    };
    // Listing many services resolves all network IDs with one Docker call.
    await expect(manager.list()).resolves.toEqual([
      { name: "caddy", config: expectedConfig, version: 7 },
      { name: "other", config: expectedConfig, version: 2 },
    ]);
    expect(listNetworksCalls).toBe(1);

    // Inspecting and re-inspecting reuse the cached network mapping, even
    // when an unknown ID is present.
    await expect(manager.inspect("caddy")).resolves.toEqual({
      name: "caddy",
      config: expectedConfig,
      version: 7,
    });
    await expect(manager.inspect("caddy")).resolves.toEqual({
      name: "caddy",
      config: expectedConfig,
      version: 7,
    });
    expect(listNetworksCalls).toBe(1);
  });

  it("refreshes the network mapping when a new target appears", async () => {
    const FIRST_ID = "va7vm7hc76x9od0gm8lqk78be";
    const SECOND_ID = "new-network-id";
    let listNetworksCalls = 0;
    let networks: { Id: string; Name: string }[] = [{ Id: FIRST_ID, Name: "apps" }];
    const specFor = (target: string) => ({
      TaskTemplate: {
        ContainerSpec: { Image: "nginx" },
        Networks: [{ Target: target }],
      },
      Mode: { Replicated: { Replicas: 1 } },
    });
    let currentSpec = specFor(FIRST_ID);
    const manager = createServiceManager(
      fakeDocker({
        listNetworks: () => {
          listNetworksCalls += 1;
          return networks;
        },
        inspect: () => ({ Spec: currentSpec, Version: { Index: 4 } }),
      }),
      rootDir,
      managerOptions,
    );

    await expect(manager.inspect("web")).resolves.toMatchObject({
      config: { networks: [{ name: "apps" }] },
    });
    expect(listNetworksCalls).toBe(1);

    networks = [...networks, { Id: SECOND_ID, Name: "internal" }];
    currentSpec = specFor(SECOND_ID);
    await expect(manager.inspect("web")).resolves.toMatchObject({
      config: { networks: [{ name: "internal" }] },
    });
    expect(listNetworksCalls).toBe(2);
  });

  it("merges stored files and reload into inspected and listed configs", async () => {
    const target = "/etc/nginx/conf.d/default.conf";
    const files = [{ target, content: "server { listen 80; }\n" }];
    const reload = ["nginx", "-s", "reload"];
    const store = new ServiceFileStore(rootDir);
    await store.write("web", files, reload);

    const spec = {
      TaskTemplate: {
        ContainerSpec: {
          Image: "nginx",
          Mounts: [
            { Type: "bind", Source: "/data", Target: "/data" },
            {
              Type: "bind",
              Source: join(rootDir, "services", "web", "files", serviceFileHostName(target)),
              Target: target,
              ReadOnly: true,
            },
          ],
        },
      },
      Mode: { Replicated: { Replicas: 1 } },
    };

    const manager = createServiceManager(
      fakeDocker({
        inspect: () => ({ Spec: spec, Version: { Index: 2 } }),
        listServices: () => [{ Spec: { Name: "web", ...spec }, Version: { Index: 2 } }],
      }),
      rootDir,
      managerOptions,
    );

    const expected: ServiceConfig = {
      image: "nginx",
      replicas: 1,
      mounts: [{ type: "bind", source: "/data", target: "/data" }],
      files,
      reload,
    };
    await expect(manager.inspect("web")).resolves.toEqual({
      name: "web",
      config: expected,
      version: 2,
    });
    await expect(manager.list()).resolves.toEqual([{ name: "web", config: expected, version: 2 }]);
  });

  it("re-inspects after create to return the new version and writes files first", async () => {
    const target = "/etc/caddy/Caddyfile";
    const desired: ServiceConfig = {
      image: "caddy",
      replicas: 1,
      files: [{ target, content: "example.com\n" }],
      reload: ["caddy", "reload"],
    };
    let createdSpec: unknown;
    let contentAtCreate: string | undefined;
    let version = 0;
    const manager = createServiceManager(
      fakeDocker({
        onCreate: async (options) => {
          const body = options as { Name: string } & Docker.ServiceSpec;
          createdSpec = body;
          version = 4;
          const store = new ServiceFileStore(rootDir);
          const stored = await store.read("caddy");
          contentAtCreate = stored.files[0]?.content;
        },
        inspect: () => ({
          Spec: createdSpec ?? {
            TaskTemplate: { ContainerSpec: { Image: "nginx" } },
            Mode: { Replicated: { Replicas: 1 } },
          },
          Version: { Index: version },
        }),
      }),
      rootDir,
      managerOptions,
    );

    await expect(manager.create("caddy", desired)).resolves.toEqual({ version: 4 });
    expect(contentAtCreate).toBe("example.com\n");
    expect(createdSpec).toMatchObject({
      Name: "caddy",
      TaskTemplate: {
        ContainerSpec: {
          Image: "caddy",
          Mounts: [
            {
              Type: "bind",
              Source: join(rootDir, "services", "caddy", "files", serviceFileHostName(target)),
              Target: target,
              ReadOnly: true,
            },
          ],
        },
      },
    });

    await expect(manager.inspect("caddy")).resolves.toEqual({
      name: "caddy",
      config: desired,
      version: 4,
    });
  });

  it("creates missing direct bind mount source directories before creating a service", async () => {
    const desired: ServiceConfig = {
      image: "nginx",
      replicas: 1,
      files: [{ target: "/etc/app/config", content: "a: 1\n" }],
      mounts: [
        { type: "bind", source: "/src/data/app", target: "/data" },
        { type: "bind", source: "/src/data/app", target: "/data-ro", readOnly: true },
        { type: "bind", source: "/src/data/cache", target: "/cache", readOnly: true },
        { type: "volume", source: "cache", target: "/named" },
      ],
    };
    const helperCreates: unknown[] = [];
    const helperRemoves: unknown[] = [];
    const events: string[] = [];
    const manager = createServiceManager(
      fakeDocker({
        createContainer: (options) => {
          helperCreates.push(options);
        },
        onContainerStart: () => {
          events.push("start");
        },
        waitContainer: () => {
          events.push("wait");
          return { StatusCode: 0 };
        },
        onContainerRemove: (options) => {
          events.push("remove");
          helperRemoves.push(options);
        },
        onCreate: () => {
          events.push("create");
        },
      }),
      rootDir,
      managerOptions,
    );

    await expect(manager.create("web", desired)).resolves.toEqual({ version: 3 });
    expect(helperCreates).toEqual([
      {
        Image: RUNNER_IMAGE,
        Cmd: [
          "sh",
          "-c",
          'mkdir -p -m 0777 "$@" && chmod 0777 "$@"',
          "sh",
          "/host/src/data/app",
          "/host/src/data/cache",
        ],
        User: "0:0",
        HostConfig: {
          NetworkMode: "none",
          Binds: ["/:/host:rw"],
          LogConfig: {
            Type: "json-file",
            Config: { "max-size": String(10 * 1024 * 1024), "max-file": "3" },
          },
        },
      },
    ]);
    expect(helperRemoves).toEqual([{ force: true }]);
    expect(events).toEqual(["start", "wait", "remove", "create"]);
  });

  it("creates missing direct bind mount source directories before updating a service", async () => {
    const desired: ServiceConfig = {
      image: "nginx",
      replicas: 1,
      mounts: [{ type: "bind", source: "/src/data/update", target: "/data" }],
    };
    const helperCreates: unknown[] = [];
    const helperRemoves: unknown[] = [];
    const events: string[] = [];
    const manager = createServiceManager(
      fakeDocker({
        createContainer: (options) => {
          helperCreates.push(options);
        },
        onContainerStart: () => {
          events.push("start");
        },
        waitContainer: () => {
          events.push("wait");
          return { StatusCode: 0 };
        },
        onContainerRemove: (options) => {
          events.push("remove");
          helperRemoves.push(options);
        },
        onUpdate: () => {
          events.push("update");
        },
      }),
      rootDir,
      managerOptions,
    );

    await expect(manager.update("web", desired, 3)).resolves.toEqual({ version: 3 });
    expect(helperCreates).toEqual([
      {
        Image: RUNNER_IMAGE,
        Cmd: [
          "sh",
          "-c",
          'mkdir -p -m 0777 "$@" && chmod 0777 "$@"',
          "sh",
          "/host/src/data/update",
        ],
        User: "0:0",
        HostConfig: {
          NetworkMode: "none",
          Binds: ["/:/host:rw"],
          LogConfig: {
            Type: "json-file",
            Config: { "max-size": String(10 * 1024 * 1024), "max-file": "3" },
          },
        },
      },
    ]);
    expect(helperRemoves).toEqual([{ force: true }]);
    expect(events).toEqual(["start", "wait", "remove", "update"]);
  });

  it("re-ensures bind mount sources before create and later updates after a previous success", async () => {
    const desired: ServiceConfig = {
      image: "nginx",
      replicas: 1,
      mounts: [{ type: "bind", source: "/src/data/app", target: "/data" }],
    };
    const helperCreates: Docker.ContainerCreateOptions[] = [];
    const events: string[] = [];
    let currentSpec: Docker.ServiceSpec | undefined;
    let version = 0;
    const manager = createServiceManager(
      fakeDocker({
        createContainer: (options) => {
          helperCreates.push(options as Docker.ContainerCreateOptions);
          events.push("helper");
        },
        onCreate: (options) => {
          currentSpec = options as Docker.ServiceSpec;
          version = 4;
          events.push("create");
        },
        onUpdate: (options) => {
          currentSpec = options as Docker.ServiceSpec;
          version += 1;
          events.push("update");
        },
        inspect: () => ({
          Spec: currentSpec ?? {
            TaskTemplate: { ContainerSpec: { Image: "nginx" } },
            Mode: { Replicated: { Replicas: 1 } },
          },
          Version: { Index: version },
        }),
      }),
      rootDir,
      managerOptions,
    );

    await expect(manager.create("web", desired)).resolves.toEqual({ version: 4 });
    expect(helperCreates).toHaveLength(1);

    // The directory may be removed and recreated with mode 0755 externally;
    // every service update must invoke the idempotent mkdir/chmod helper again.
    await expect(manager.update("web", { ...desired, replicas: 2 }, 4)).resolves.toEqual({
      version: 5,
    });
    expect(helperCreates).toHaveLength(2);
    for (const create of helperCreates) {
      expect(create.Cmd).toEqual([
        "sh",
        "-c",
        'mkdir -p -m 0777 "$@" && chmod 0777 "$@"',
        "sh",
        "/host/src/data/app",
      ]);
    }
    expect(events).toEqual(["helper", "create", "helper", "update"]);
  });

  it("re-ensures bind mount sources before a forced file-only update roll", async () => {
    const target = "/etc/app/config.yaml";
    const initial: ServiceConfig = {
      image: "nginx",
      replicas: 1,
      mounts: [{ type: "bind", source: "/src/data/files", target: "/data" }],
      files: [{ target, content: "a: 1\n" }],
    };
    const store = new ServiceFileStore(rootDir);
    await store.write("web", initial.files, initial.reload);
    const initialSpec = toSwarm(initial, { filesDirectory: store.filesDirectory("web") });
    const next: ServiceConfig = {
      ...initial,
      files: [{ target, content: "a: 2\n" }],
    };

    let liveSpec: Docker.ServiceSpec = initialSpec;
    let version = 5;
    const helperCreates: Docker.ContainerCreateOptions[] = [];
    const events: string[] = [];
    const manager = createServiceManager(
      fakeDocker({
        createContainer: (options) => {
          helperCreates.push(options as Docker.ContainerCreateOptions);
          events.push("helper");
        },
        inspect: () => ({ Spec: liveSpec, Version: { Index: version } }),
        onUpdate: () => {
          events.push("update");
          liveSpec = toSwarm(next, { filesDirectory: store.filesDirectory("web") });
          version = 6;
        },
      }),
      rootDir,
      managerOptions,
    );

    await expect(manager.update("web", next, 5)).resolves.toEqual({ version: 6 });
    expect(helperCreates).toHaveLength(1);
    expect(helperCreates[0]?.Cmd).toEqual([
      "sh",
      "-c",
      'mkdir -p -m 0777 "$@" && chmod 0777 "$@"',
      "sh",
      "/host/src/data/files",
    ]);
    expect(events).toEqual(["helper", "update"]);
  });

  it("creates nested bind mount source directories before creating a service", async () => {
    const helperCreates: Docker.ContainerCreateOptions[] = [];
    const manager = createServiceManager(
      fakeDocker({
        createContainer: (options) => {
          helperCreates.push(options as Docker.ContainerCreateOptions);
        },
      }),
      rootDir,
      managerOptions,
    );

    await manager.create("web", {
      image: "nginx",
      replicas: 1,
      mounts: [{ type: "bind", source: "/src/data/agent/uploads", target: "/uploads" }],
    });

    expect(helperCreates).toHaveLength(1);
    expect(helperCreates[0]?.Cmd).toEqual([
      "sh",
      "-c",
      'mkdir -p -m 0777 "$@" && chmod 0777 "$@"',
      "sh",
      "/host/src/data/agent/uploads",
    ]);
  });

  it("does not run the bind directory helper for no mounts or volume/file mounts", async () => {
    const helperCreates: unknown[] = [];
    const manager = createServiceManager(
      fakeDocker({
        createContainer: (options) => {
          helperCreates.push(options);
        },
      }),
      rootDir,
      managerOptions,
    );

    await manager.create("web", {
      image: "nginx",
      replicas: 1,
      files: [{ target: "/etc/app.conf", content: "x\n" }],
    });
    await manager.create("vol", config);
    await manager.update(
      "vol",
      {
        ...config,
        mounts: [{ type: "volume", source: "cache", target: "/cache" }],
      },
      3,
    );

    expect(helperCreates).toHaveLength(0);
  });

  it("fails clearly and removes the helper when mkdir exits non-zero", async () => {
    const helperRemoves: unknown[] = [];
    let serviceCreated = false;
    const manager = createServiceManager(
      fakeDocker({
        waitContainer: () => ({ StatusCode: 17 }),
        onContainerRemove: (options) => {
          helperRemoves.push(options);
        },
        onCreate: () => {
          serviceCreated = true;
        },
      }),
      rootDir,
      managerOptions,
    );

    await expect(
      manager.create("web", {
        image: "nginx",
        replicas: 1,
        mounts: [{ type: "bind", source: "/src/data/fail", target: "/data" }],
      }),
    ).rejects.toThrow(
      "failed to create bind mount source directories on the host (/src/data/fail): mkdir helper exited with status 17",
    );
    expect(helperRemoves).toEqual([{ force: true }]);
    expect(serviceCreated).toBe(false);
  });

  it("rejects relative, escaping or unnormalized bind mount sources before Docker calls", async () => {
    let called = false;
    const manager = createServiceManager(
      fakeDocker({
        createContainer: () => {
          called = true;
        },
        onCreate: () => {
          called = true;
        },
        onUpdate: () => {
          called = true;
        },
      }),
      rootDir,
      managerOptions,
    );

    await expect(
      manager.create("web", {
        image: "nginx",
        replicas: 1,
        mounts: [{ type: "bind", source: "src/data/app", target: "/data" }],
      }),
    ).rejects.toThrow(/invalid bind mount source "src\/data\/app": path must be absolute/);

    await expect(
      manager.create("web", {
        image: "nginx",
        replicas: 1,
        mounts: [{ type: "bind", source: "/src/../etc", target: "/data" }],
      }),
    ).rejects.toThrow(/invalid bind mount source "\/src\/..\/etc": path must be normalized/);

    await expect(
      manager.update(
        "web",
        {
          image: "nginx",
          replicas: 1,
          mounts: [{ type: "bind", source: "/src/./data", target: "/data" }],
        },
        3,
      ),
    ).rejects.toThrow(/invalid bind mount source "\/src\/\.\/data": path must be normalized/);

    expect(called).toBe(false);
  });

  it("maps Docker's out-of-sequence error to a version conflict", async () => {
    const manager = createServiceManager(
      fakeDocker({
        update: () => {
          throw dockerError(500, "rpc error: update out of sequence");
        },
      }),
      rootDir,
      managerOptions,
    );

    await expect(manager.update("web", config, 2)).rejects.toBeInstanceOf(
      ServiceVersionConflictError,
    );
  });

  it("forwards matching registry auth when creating and updating services", async () => {
    const auth = { username: "user", password: "secret", serveraddress: "ghcr.io" };
    const created: { body: unknown; auth: unknown }[] = [];
    const updated: { body: unknown; auth: unknown }[] = [];
    const manager = createServiceManager(
      fakeDocker({
        onCreate: (body, createAuth) => {
          created.push({ body, auth: createAuth });
        },
        onUpdate: (body, updateAuth) => {
          updated.push({ body, auth: updateAuth });
        },
      }),
      rootDir,
      {
        runnerImage: RUNNER_IMAGE,
        dockerAuth: {
          authForImage: (image) => (image.startsWith("ghcr.io/etienne-dldc/") ? auth : undefined),
          authenticate: () => undefined,
        },
      },
    );

    const privateConfig: ServiceConfig = {
      image: "ghcr.io/etienne-dldc/app:latest",
      replicas: 1,
    };
    await manager.create("app", privateConfig);
    expect(created).toHaveLength(1);
    expect(created[0]?.auth).toEqual(auth);
    expect(created[0]?.body).toMatchObject({
      Name: "app",
      TaskTemplate: { ContainerSpec: { Image: privateConfig.image } },
    });

    await manager.update("app", privateConfig, 3);
    expect(updated).toHaveLength(1);
    expect(updated[0]?.auth).toEqual(auth);
    expect(updated[0]?.body).toMatchObject({ Name: "app", version: 3 });

    await manager.create("public", { image: "nginx:latest", replicas: 1 });
    expect(created[1]?.auth).toBeUndefined();
  });

  it("sends the service name in the update body", async () => {
    let body: unknown;
    const manager = createServiceManager(
      fakeDocker({
        inspect: () => ({
          Spec: {
            TaskTemplate: { ContainerSpec: { Image: "nginx" } },
            Mode: { Replicated: { Replicas: 1 } },
            UpdateConfig: {
              Parallelism: 1,
              Delay: 5_000_000_000,
              FailureAction: "pause",
              Monitor: 5_000_000_000,
              MaxFailureRatio: 0,
              Order: "stop-first",
            },
          },
          Version: { Index: 8 },
        }),
        onUpdate: (options) => {
          body = options;
        },
      }),
      rootDir,
      managerOptions,
    );

    await manager.update("web", { ...config, replicas: 2 }, 7);

    expect(body).toMatchObject({ Name: "web", version: 7 });
  });

  it("writes bounded log config, supports overrides and ignores explicit defaults", async () => {
    let createdBody: unknown;
    const manager = createServiceManager(
      fakeDocker({
        onCreate: (options) => {
          createdBody = options;
        },
        inspect: () => ({
          Spec: {
            TaskTemplate: {
              ContainerSpec: { Image: "nginx" },
              LogDriver: {
                Name: "json-file",
                Options: { "max-size": String(10 * 1024 * 1024), "max-file": "3" },
              },
            },
            Mode: { Replicated: { Replicas: 1 } },
          },
          Version: { Index: 3 },
        }),
      }),
      rootDir,
      managerOptions,
    );

    await manager.create("web", { image: "nginx", replicas: 1 });
    expect(createdBody).toMatchObject({
      TaskTemplate: {
        LogDriver: {
          Name: "json-file",
          Options: { "max-size": String(10 * 1024 * 1024), "max-file": "3" },
        },
      },
    });

    // Inspect omits the default, and explicit default logging is a no-op update.
    await expect(manager.inspect("web")).resolves.toEqual({
      name: "web",
      config: { image: "nginx", replicas: 1 },
      version: 3,
    });
    let updates = 0;
    const noopManager = createServiceManager(
      fakeDocker({
        inspect: () => ({
          Spec: {
            TaskTemplate: {
              ContainerSpec: { Image: "nginx" },
              LogDriver: {
                Name: "json-file",
                Options: { "max-size": String(10 * 1024 * 1024), "max-file": "3" },
              },
            },
            Mode: { Replicated: { Replicas: 1 } },
          },
          Version: { Index: 3 },
        }),
        onUpdate: () => {
          updates += 1;
        },
      }),
      rootDir,
      managerOptions,
    );
    await expect(
      noopManager.update(
        "web",
        {
          image: "nginx",
          replicas: 1,
          logging: { maxSizeBytes: 10 * 1024 * 1024, maxFiles: 3 },
        },
        3,
      ),
    ).resolves.toEqual({ version: 3 });
    expect(updates).toBe(0);

    let updateBody: unknown;
    const customManager = createServiceManager(
      fakeDocker({
        inspect: () => ({
          Spec: {
            TaskTemplate: {
              ContainerSpec: { Image: "nginx" },
              LogDriver: {
                Name: "json-file",
                Options: { "max-size": String(10 * 1024 * 1024), "max-file": "3" },
              },
            },
            Mode: { Replicated: { Replicas: 1 } },
          },
          Version: { Index: 4 },
        }),
        onUpdate: (options) => {
          updateBody = options;
        },
      }),
      rootDir,
      {
        runnerImage: RUNNER_IMAGE,
        loggingDefaults: { maxSizeBytes: 2 * 1024 * 1024, maxFiles: 5 },
      },
    );
    await customManager.update("web", { image: "nginx", replicas: 1, logging: { maxFiles: 2 } }, 4);
    expect(updateBody).toMatchObject({
      TaskTemplate: {
        LogDriver: {
          Name: "json-file",
          Options: { "max-size": String(2 * 1024 * 1024), "max-file": "2" },
        },
      },
    });
  });

  it("hot-reloads in place for content-only and mode-only file changes", async () => {
    const target = "/etc/caddy/Caddyfile";
    const initial: ServiceConfig = {
      image: "caddy",
      replicas: 1,
      files: [{ target, content: "old config\n" }],
      reload: ["caddy", "reload"],
    };
    const store = new ServiceFileStore(rootDir);
    await store.write("caddy", initial.files, initial.reload);
    const spec = toSwarm(initial, { filesDirectory: store.filesDirectory("caddy") });
    const liveSpec = {
      ...spec,
      TaskTemplate: {
        ...spec.TaskTemplate,
        // Docker reports its default restart delay even without restart config.
        RestartPolicy: { Condition: "any", Delay: 5_000_000_000, MaxAttempts: 0 },
      },
    };

    let updates = 0;
    const execCalls: { containerId: string; options: unknown }[] = [];
    const manager = createServiceManager(
      fakeDocker({
        inspect: () => ({ Spec: liveSpec, Version: { Index: 5 } }),
        onUpdate: () => {
          updates += 1;
        },
        tasks: [runningTask("container-1"), runningTask("container-2")],
        onExec: (containerId, options) => {
          execCalls.push({ containerId, options });
        },
        exec: () => ({ exitCode: 0, output: "reloaded\n" }),
      }),
      rootDir,
      managerOptions,
    );

    const contentChanged: ServiceConfig = {
      ...initial,
      files: [{ target, content: "new config\n" }],
    };
    await expect(manager.update("caddy", contentChanged, 5)).resolves.toEqual({ version: 5 });
    expect(updates).toBe(0);
    expect(execCalls.map((call) => call.containerId)).toEqual(["container-1", "container-2"]);
    expect(execCalls[0]?.options).toMatchObject({ Cmd: ["caddy", "reload"] });
    await expect(store.read("caddy")).resolves.toEqual({
      files: [{ target, content: "new config\n" }],
      reload: ["caddy", "reload"],
    });

    const modeChanged: ServiceConfig = {
      ...initial,
      files: [{ target, content: "new config\n", mode: 0o600 }],
    };
    await expect(manager.update("caddy", modeChanged, 5)).resolves.toEqual({ version: 5 });
    expect(updates).toBe(0);
    expect(execCalls).toHaveLength(4);
    await expect(store.read("caddy")).resolves.toEqual({
      files: [{ target, content: "new config\n", mode: 0o600 }],
      reload: ["caddy", "reload"],
    });
  });

  it("hot-reloads a file-only caddy change with realistic inspected network IDs and restart defaults", async () => {
    const APPS_ID = "va7vm7hc76x9od0gm8lqk78be";
    const DEPLOYER_API_ID = "lppoowsn9v6cqotapfx83ibgs";
    const target = "/etc/caddy/Caddyfile";
    const reload = ["caddy", "reload", "--config", target, "--adapter", "caddyfile"];
    const initial: ServiceConfig = {
      image: "ghcr.io/etienne-dldc/caddy-image:latest",
      replicas: 1,
      command: ["run", "--config", target, "--adapter", "caddyfile"],
      ports: [{ target: 80, published: 80 }],
      networks: [{ name: "apps" }, { name: "deployer-api", aliases: ["caddy"] }],
      mounts: [{ type: "bind", source: "/data/caddy/data", target: "/data" }],
      files: [{ target, content: 'example.com { respond "old" }\n' }],
      reload,
      stopGracePeriodMs: 30_000,
    };
    const store = new ServiceFileStore(rootDir);
    await store.write("caddy", initial.files, initial.reload);
    const generated = toSwarm(initial, { filesDirectory: store.filesDirectory("caddy") });
    // Mimic Docker inspect: network names are resolved to IDs, aliases stay,
    // and Docker fills its default restart/update/rollback policies.
    const liveSpec: Docker.ServiceSpec = {
      ...generated,
      TaskTemplate: {
        ...generated.TaskTemplate,
        Networks: [{ Target: APPS_ID }, { Target: DEPLOYER_API_ID, Aliases: ["caddy"] }],
        RestartPolicy: { Condition: "any", Delay: 5_000_000_000, MaxAttempts: 0 },
      },
      UpdateConfig: {
        Parallelism: 1,
        Delay: 5_000_000_000,
        FailureAction: "pause",
        Monitor: 5_000_000_000,
        MaxFailureRatio: 0,
        Order: "stop-first",
      },
      RollbackConfig: {
        Parallelism: 1,
        Delay: 5_000_000_000,
        FailureAction: "pause",
        Monitor: 5_000_000_000,
        MaxFailureRatio: 0,
        Order: "stop-first",
      },
    };

    let listNetworksCalls = 0;
    let updates = 0;
    const execCalls: { containerId: string; options: unknown }[] = [];
    const manager = createServiceManager(
      fakeDocker({
        listNetworks: () => {
          listNetworksCalls += 1;
          return [
            { Id: APPS_ID, Name: "apps" },
            { Id: DEPLOYER_API_ID, Name: "deployer-api" },
          ];
        },
        inspect: () => ({ Spec: liveSpec, Version: { Index: 5 } }),
        onUpdate: () => {
          updates += 1;
        },
        tasks: [runningTask("container-1")],
        onExec: (containerId, options) => {
          execCalls.push({ containerId, options });
        },
        exec: () => ({ exitCode: 0, output: "reloaded\n" }),
      }),
      rootDir,
      managerOptions,
    );

    await expect(manager.inspect("caddy")).resolves.toMatchObject({
      config: {
        networks: [{ name: "apps" }, { name: "deployer-api", aliases: ["caddy"] }],
        files: initial.files,
        reload,
      },
      version: 5,
    });

    const contentChanged: ServiceConfig = {
      ...initial,
      files: [{ target, content: 'example.com { respond "new" }\n' }],
    };
    await expect(manager.update("caddy", contentChanged, 5)).resolves.toEqual({ version: 5 });
    expect(updates).toBe(0);
    expect(execCalls).toEqual([
      { containerId: "container-1", options: expect.objectContaining({ Cmd: reload }) },
    ]);
    expect(listNetworksCalls).toBe(1);
    await expect(store.read("caddy")).resolves.toEqual({
      files: contentChanged.files,
      reload,
    });

    // Re-applying the same config (files are read from controller storage) is
    // a no-op: no service update and no second reload.
    await expect(manager.update("caddy", contentChanged, 5)).resolves.toEqual({ version: 5 });
    expect(updates).toBe(0);
    expect(execCalls).toHaveLength(1);
  });

  it("forces a task roll for an auth-portal-style file change without reload", async () => {
    const APPS_ID = "va7vm7hc76x9od0gm8lqk78be";
    const target = "/etc/auth-portal/config.json";
    const initial: ServiceConfig = {
      image: "ghcr.io/etienne-dldc/auth-portal:latest",
      replicas: 2,
      env: [{ name: "PORT", value: "3000" }],
      networks: [{ name: "apps", aliases: ["auth-portal"] }],
      files: [{ target, content: '{"mode":"old"}\n' }],
    };
    const store = new ServiceFileStore(rootDir);
    await store.write("auth-portal", initial.files, initial.reload);
    const generated = toSwarm(initial, { filesDirectory: store.filesDirectory("auth-portal") });
    const liveSpec: Docker.ServiceSpec = {
      ...generated,
      TaskTemplate: {
        ...generated.TaskTemplate,
        Networks: [{ Target: APPS_ID, Aliases: ["auth-portal"] }],
        ForceUpdate: 2,
        RestartPolicy: { Condition: "any", Delay: 5_000_000_000, MaxAttempts: 0 },
      },
      UpdateConfig: {
        Parallelism: 1,
        Delay: 5_000_000_000,
        FailureAction: "pause",
        Monitor: 5_000_000_000,
        MaxFailureRatio: 0,
        Order: "stop-first",
      },
      RollbackConfig: {
        Parallelism: 1,
        Delay: 5_000_000_000,
        FailureAction: "pause",
        Monitor: 5_000_000_000,
        MaxFailureRatio: 0,
        Order: "stop-first",
      },
    };

    let version = 11;
    let currentSpec = liveSpec;
    const updateBodies: unknown[] = [];
    let contentAtUpdate: string | undefined;
    let execs = 0;
    const manager = createServiceManager(
      fakeDocker({
        listNetworks: () => [{ Id: APPS_ID, Name: "apps" }],
        inspect: () => ({ Spec: currentSpec, Version: { Index: version } }),
        onUpdate: async (body) => {
          updateBodies.push(body);
          const stored = await store.read("auth-portal");
          contentAtUpdate = stored.files[0]?.content;
          const nextSpec = body as Docker.ServiceSpec;
          currentSpec = {
            ...currentSpec,
            TaskTemplate: nextSpec.TaskTemplate,
          };
          version = 12;
        },
        tasks: [runningTask("container-1"), runningTask("container-2")],
        onExec: () => {
          execs += 1;
        },
      }),
      rootDir,
      managerOptions,
    );

    const next: ServiceConfig = {
      ...initial,
      files: [{ target, content: '{"mode":"new"}\n' }],
    };
    await expect(manager.update("auth-portal", next, 11)).resolves.toEqual({ version: 12 });
    expect(updateBodies).toHaveLength(1);
    expect(updateBodies[0]).toMatchObject({
      Name: "auth-portal",
      version: 11,
      TaskTemplate: {
        ForceUpdate: 3,
        ContainerSpec: {
          Image: initial.image,
          Env: ["PORT=3000"],
        },
        Networks: [{ Target: "apps", Aliases: ["auth-portal"] }],
      },
      Mode: { Replicated: { Replicas: 2 } },
    });
    expect(contentAtUpdate).toBe('{"mode":"new"}\n');
    expect(execs).toBe(0);
    await expect(store.read("auth-portal")).resolves.toEqual({
      files: next.files,
    });

    // Re-applying the unchanged declared files does not force another roll.
    await expect(manager.update("auth-portal", next, 12)).resolves.toEqual({ version: 12 });
    expect(updateBodies).toHaveLength(1);
    expect(execs).toBe(0);
  });

  it("updates non-task config and reloads changed files when reload is declared", async () => {
    const target = "/etc/caddy/Caddyfile";
    const initial: ServiceConfig = {
      image: "caddy",
      replicas: 1,
      files: [{ target, content: "old\n" }],
      reload: ["caddy", "reload"],
    };
    const store = new ServiceFileStore(rootDir);
    await store.write("caddy", initial.files, initial.reload);
    const spec = toSwarm(initial, { filesDirectory: store.filesDirectory("caddy") });

    let version = 5;
    let currentSpec = spec;
    let updates = 0;
    let updateBody: unknown;
    const execCalls: { containerId: string; options: unknown }[] = [];
    const manager = createServiceManager(
      fakeDocker({
        inspect: () => ({ Spec: currentSpec, Version: { Index: version } }),
        onUpdate: (body) => {
          updates += 1;
          updateBody = body;
          currentSpec = body as Docker.ServiceSpec;
          version = 6;
        },
        tasks: [runningTask("container-1")],
        onExec: (containerId, options) => {
          execCalls.push({ containerId, options });
        },
      }),
      rootDir,
      managerOptions,
    );

    const next: ServiceConfig = {
      ...initial,
      labels: [{ name: "edge", value: "enabled" }],
      files: [{ target, content: "new\n" }],
    };
    await expect(manager.update("caddy", next, 5)).resolves.toEqual({ version: 6 });
    expect(updates).toBe(1);
    expect(updateBody).toMatchObject({
      Name: "caddy",
      Labels: { edge: "enabled" },
    });
    expect(updateBody).not.toHaveProperty("TaskTemplate.ForceUpdate");
    expect(execCalls).toHaveLength(1);
    expect(execCalls[0]).toEqual({
      containerId: "container-1",
      options: expect.objectContaining({ Cmd: ["caddy", "reload"] }),
    });
  });

  it("forces a roll when files and only non-task config change without reload", async () => {
    const target = "/etc/auth-portal/config.json";
    const initial: ServiceConfig = {
      image: "auth-portal",
      replicas: 1,
      files: [{ target, content: '{"mode":"old"}\n' }],
    };
    const store = new ServiceFileStore(rootDir);
    await store.write("auth-portal", initial.files, initial.reload);
    const spec = toSwarm(initial, { filesDirectory: store.filesDirectory("auth-portal") });

    let version = 5;
    let currentSpec = spec;
    let updateBody: unknown;
    const manager = createServiceManager(
      fakeDocker({
        inspect: () => ({ Spec: currentSpec, Version: { Index: version } }),
        onUpdate: (body) => {
          updateBody = body;
          currentSpec = body as Docker.ServiceSpec;
          version = 6;
        },
      }),
      rootDir,
      managerOptions,
    );

    const next: ServiceConfig = {
      ...initial,
      labels: [{ name: "edge", value: "enabled" }],
      files: [{ target, content: '{"mode":"new"}\n' }],
    };
    await expect(manager.update("auth-portal", next, 5)).resolves.toEqual({ version: 6 });
    expect(updateBody).toMatchObject({
      TaskTemplate: { ForceUpdate: 1 },
      Labels: { edge: "enabled" },
    });
  });

  it("rejects a stale files-only update before rewriting files or running reload", async () => {
    const target = "/etc/caddy/Caddyfile";
    const initial: ServiceConfig = {
      image: "caddy",
      replicas: 1,
      files: [{ target, content: "old\n" }],
      reload: ["caddy", "reload"],
    };
    const store = new ServiceFileStore(rootDir);
    await store.write("caddy", initial.files, initial.reload);
    const spec = toSwarm(initial, { filesDirectory: store.filesDirectory("caddy") });

    let updates = 0;
    let execs = 0;
    const manager = createServiceManager(
      fakeDocker({
        inspect: () => ({ Spec: spec, Version: { Index: 5 } }),
        onUpdate: () => {
          updates += 1;
        },
        tasks: [runningTask("container-1")],
        onExec: () => {
          execs += 1;
        },
      }),
      rootDir,
      managerOptions,
    );

    await expect(
      manager.update("caddy", { ...initial, files: [{ target, content: "new\n" }] }, 4),
    ).rejects.toBeInstanceOf(ServiceVersionConflictError);
    expect(updates).toBe(0);
    expect(execs).toBe(0);
    await expect(store.read("caddy")).resolves.toEqual({
      files: [{ target, content: "old\n" }],
      reload: ["caddy", "reload"],
    });
  });

  it("rolls the service after writing files when reload is absent", async () => {
    const target = "/etc/app/config.yaml";
    const initial: ServiceConfig = {
      image: "nginx",
      replicas: 1,
      files: [{ target, content: "a: 1\n" }],
    };
    const store = new ServiceFileStore(rootDir);
    await store.write("web", initial.files, initial.reload);
    const initialSpec = toSwarm(initial, { filesDirectory: store.filesDirectory("web") });
    const next: ServiceConfig = {
      ...initial,
      files: [{ target, content: "a: 2\n" }],
    };
    const nextSpec = toSwarm(next, { filesDirectory: store.filesDirectory("web") });

    let liveSpec: Docker.ServiceSpec = initialSpec;
    let version = 5;
    let updates = 0;
    let contentAtUpdate: string | undefined;
    const manager = createServiceManager(
      fakeDocker({
        inspect: () => ({ Spec: liveSpec, Version: { Index: version } }),
        onUpdate: async () => {
          updates += 1;
          const stored = await store.read("web");
          contentAtUpdate = stored.files[0]?.content;
          liveSpec = nextSpec;
          version = 6;
        },
      }),
      rootDir,
      managerOptions,
    );

    await expect(manager.update("web", next, 5)).resolves.toEqual({ version: 6 });
    expect(updates).toBe(1);
    expect(contentAtUpdate).toBe("a: 2\n");
  });

  it("rolls the service when the declared file target set changes", async () => {
    const first = { target: "/etc/app/a.conf", content: "a\n" };
    const second = { target: "/etc/app/b.conf", content: "b\n" };
    const initial: ServiceConfig = {
      image: "nginx",
      replicas: 1,
      files: [first],
      reload: ["reload"],
    };
    const store = new ServiceFileStore(rootDir);
    await store.write("web", initial.files, initial.reload);
    const next: ServiceConfig = {
      ...initial,
      files: [first, second],
    };
    const initialSpec = toSwarm(initial, { filesDirectory: store.filesDirectory("web") });
    const nextSpec = toSwarm(next, { filesDirectory: store.filesDirectory("web") });

    let liveSpec: Docker.ServiceSpec = initialSpec;
    let version = 5;
    let updates = 0;
    let execs = 0;
    const manager = createServiceManager(
      fakeDocker({
        inspect: () => ({ Spec: liveSpec, Version: { Index: version } }),
        onUpdate: () => {
          updates += 1;
          liveSpec = nextSpec;
          version = 6;
        },
        tasks: [runningTask("container-1")],
        onExec: () => {
          execs += 1;
        },
      }),
      rootDir,
      managerOptions,
    );

    await expect(manager.update("web", next, 5)).resolves.toEqual({ version: 6 });
    expect(updates).toBe(1);
    expect(execs).toBe(0);
    await expect(store.read("web")).resolves.toEqual({
      files: [first, second],
      reload: ["reload"],
    });
  });

  it("propagates a reload failure from a files-only update", async () => {
    const target = "/etc/caddy/Caddyfile";
    const initial: ServiceConfig = {
      image: "caddy",
      replicas: 1,
      files: [{ target, content: "old\n" }],
      reload: ["caddy", "reload"],
    };
    const store = new ServiceFileStore(rootDir);
    await store.write("caddy", initial.files, initial.reload);
    const spec = toSwarm(initial, { filesDirectory: store.filesDirectory("caddy") });

    const manager = createServiceManager(
      fakeDocker({
        inspect: () => ({ Spec: spec, Version: { Index: 5 } }),
        tasks: [runningTask("container-1")],
        exec: () => ({ exitCode: 1, output: "invalid config\n" }),
      }),
      rootDir,
      managerOptions,
    );

    await expect(
      manager.update("caddy", { ...initial, files: [{ target, content: "new\n" }] }, 5),
    ).rejects.toThrow(/invalid config/);
    await expect(readFile(store.metadataPath("caddy"), "utf8")).resolves.toContain(target);
  });

  it("treats removing a missing service as success and cleans up files", async () => {
    const store = new ServiceFileStore(rootDir);
    await store.write("web", [{ target: "/etc/app.conf", content: "x" }], undefined);
    const manager = createServiceManager(
      fakeDocker({
        remove: () => {
          throw dockerError(404, "service web not found");
        },
        inspect: () => {
          throw dockerError(404, "service web not found");
        },
      }),
      rootDir,
      managerOptions,
    );

    await expect(manager.remove("web")).resolves.toBeNull();
    await expect(stat(store.directory("web"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("resolves convergence once every task is running", async () => {
    const manager = createServiceManager(
      fakeDocker({
        inspect: () => ({
          Spec: {
            TaskTemplate: { ContainerSpec: { Image: "nginx" } },
            Mode: { Replicated: { Replicas: 2 } },
          },
          Version: { Index: 1 },
        }),
        tasks: [{ Status: { State: "running" } }, { Status: { State: "running" } }],
      }),
      rootDir,
      managerOptions,
    );

    await expect(manager.serviceConverged("web", 0)).resolves.toBeNull();
  });

  it("reports the surviving tasks when convergence times out", async () => {
    const manager = createServiceManager(
      fakeDocker({
        inspect: () => ({
          Spec: {
            TaskTemplate: { ContainerSpec: { Image: "nginx" } },
            Mode: { Replicated: { Replicas: 2 } },
          },
          Version: { Index: 1 },
        }),
        tasks: [{ Status: { State: "running" } }, { Status: { State: "pending" } }],
      }),
      rootDir,
      managerOptions,
    );

    await expect(manager.serviceConverged("web", 0)).rejects.toThrow(
      /did not converge.*running 1\/2/,
    );
  });
});
