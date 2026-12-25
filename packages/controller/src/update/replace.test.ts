import type Docker from "dockerode";
import { describe, expect, it } from "vitest";
import { ControllerReplacementError, replaceControllerContainer } from "./replace.ts";

const OLD_ID = "1111111111111111111111111111111111111111111111111111111111111111";
const NEW_ID = "2222222222222222222222222222222222222222222222222222222222222222";
const OLD_SHORT = OLD_ID.slice(0, 12);

interface FakeDockerOptions {
  startNewError?: Error;
  createError?: Error;
  health?: string[];
  healthTimeout?: boolean;
  removeOldError?: Error;
  networkMode?: string;
}

interface FakeContainerState {
  id: string;
  name: string;
  running: boolean;
  removed: boolean;
  networks: Set<string>;
  healthIndex: number;
}

function dockerError(statusCode: number, message: string): Error {
  return Object.assign(new Error(message), { statusCode, json: { message } });
}

function createFakeDocker(options: FakeDockerOptions = {}) {
  const log: string[] = [];
  const removedRefs: string[] = [];
  const healthSequence = options.health ?? ["starting", "healthy"];
  const containers: FakeContainerState[] = [
    {
      id: OLD_ID,
      name: "deployer-controller",
      running: true,
      removed: false,
      networks: new Set(["bridge", "deployer-api", "extra-net"]),
      healthIndex: 0,
    },
  ];
  let createOptions: Docker.ContainerCreateOptions | undefined;

  function resolveRef(ref: string): FakeContainerState {
    const container = containers.find(
      (candidate) => !candidate.removed && (candidate.id === ref || candidate.name === ref),
    );
    if (container === undefined) {
      throw dockerError(404, `No such container: ${ref}`);
    }
    return container;
  }

  function labelFor(container: FakeContainerState): string {
    return container.id === OLD_ID ? "old" : "new";
  }

  function inspectInfo(container: FakeContainerState): Docker.ContainerInspectInfo {
    const networks: Record<string, unknown> = {};
    for (const name of container.networks) {
      if (container.id === OLD_ID && name === "deployer-api") {
        networks[name] = { Aliases: ["deployer-controller", OLD_SHORT, OLD_ID] };
      } else if (name === "extra-net") {
        networks[name] = { Aliases: ["controller-extra"] };
      } else {
        networks[name] = { Aliases: null };
      }
    }

    const status = healthSequence[Math.min(container.healthIndex, healthSequence.length - 1)];
    container.healthIndex += 1;

    return {
      Id: container.id,
      State: {
        Running: container.running,
        Status: container.running ? "running" : container.id === OLD_ID ? "exited" : "created",
        ExitCode: 0,
        ...(container.id === NEW_ID
          ? {
              Health:
                status === undefined
                  ? undefined
                  : {
                      Status: options.healthTimeout === true ? "starting" : status,
                      FailingStreak: 0,
                      Log: [],
                    },
            }
          : {}),
      },
      Config:
        container.id === OLD_ID
          ? {
              Image: "ghcr.io/etienne-dldc/deployer:0.8.0",
              User: "0:0",
              Env: ["DEPLOYER_TOKEN=secret", "DEPLOYER_DATA_DIR=/root/deployer-data", "PORT=8787"],
              Cmd: ["node", "dist/main.mjs"],
              Entrypoint: null,
              WorkingDir: "/app",
              Labels: { "com.deployer.managed": "true", "org.example.label": "value" },
              ExposedPorts: { "8787/tcp": {} },
              Healthcheck: {
                Test: ["CMD-SHELL", "true"],
                Interval: 30_000_000_000,
                Timeout: 5_000_000_000,
                StartPeriod: 5_000_000_000,
                Retries: 3,
              },
              StopSignal: "SIGTERM",
              StopTimeout: 30,
            }
          : { Image: "ghcr.io/etienne-dldc/deployer:0.9.0" },
      HostConfig:
        container.id === OLD_ID
          ? {
              Binds: [
                "/var/run/docker.sock:/var/run/docker.sock",
                "/root/.docker:/root/.docker:ro",
                "/etc/deployer/token:/etc/deployer/token:ro",
                "/root/deployer-data:/root/deployer-data",
              ],
              Mounts: [{ Type: "bind", Source: "/extra", Target: "/extra", ReadOnly: true }],
              PortBindings: { "8787/tcp": [{ HostIp: "127.0.0.1", HostPort: "8787" }] },
              RestartPolicy: { Name: "unless-stopped", MaximumRetryCount: 0 },
              NetworkMode: options.networkMode ?? "bridge",
              AutoRemove: false,
            }
          : { NetworkMode: options.networkMode ?? "bridge" },
      NetworkSettings: { Networks: networks },
    } as unknown as Docker.ContainerInspectInfo;
  }

  // Like dockerode, a handle stores the name or ID it was created with and
  // resolves it on every request. A stale name must therefore fail or resolve
  // to whichever container currently owns that name.
  function makeHandle(ref: string): Docker.Container {
    return {
      id: ref,
      inspect: async () => {
        const container = resolveRef(ref);
        log.push(`${labelFor(container)}.inspect`);
        return inspectInfo(container);
      },
      stop: async () => {
        const container = resolveRef(ref);
        log.push(`${labelFor(container)}.stop`);
        container.running = false;
      },
      rename: async (renameOptions: unknown) => {
        const container = resolveRef(ref);
        const name = (renameOptions as { name: string }).name;
        log.push(`${labelFor(container)}.rename:${name}`);
        const conflict = containers.find(
          (candidate) =>
            !candidate.removed && candidate.id !== container.id && candidate.name === name,
        );
        if (conflict !== undefined) {
          throw dockerError(409, `container name ${JSON.stringify(name)} is already in use`);
        }
        container.name = name;
      },
      start: async () => {
        const container = resolveRef(ref);
        log.push(`${labelFor(container)}.start`);
        if (container.id === NEW_ID && options.startNewError !== undefined) {
          throw options.startNewError;
        }
        container.running = true;
      },
      remove: async () => {
        const container = resolveRef(ref);
        log.push(`${labelFor(container)}.remove`);
        removedRefs.push(ref);
        if (container.id === OLD_ID && options.removeOldError !== undefined) {
          throw options.removeOldError;
        }
        container.running = false;
        container.removed = true;
        container.networks.clear();
      },
    } as unknown as Docker.Container;
  }

  const docker = {
    getContainer: (ref: string) => makeHandle(ref),
    getNetwork: (name: string) => ({
      disconnect: async (disconnectOptions: { Container: string }) => {
        log.push(`network.disconnect:${name}:${disconnectOptions.Container}`);
        const container = resolveRef(disconnectOptions.Container);
        if (!container.networks.has(name)) {
          throw dockerError(
            500,
            `container ${disconnectOptions.Container} is not connected to network ${name}`,
          );
        }
        container.networks.delete(name);
      },
      connect: async (connectOptions: { Container: string; EndpointConfig?: unknown }) => {
        log.push(`network.connect:${name}:${connectOptions.Container}`);
        const container = resolveRef(connectOptions.Container);
        if (container.networks.has(name)) {
          throw dockerError(
            409,
            `container ${connectOptions.Container} is already attached to network ${name}`,
          );
        }
        container.networks.add(name);
      },
    }),
    createContainer: async (create: Docker.ContainerCreateOptions) => {
      log.push("create");
      createOptions = create;
      if (options.createError !== undefined) throw options.createError;
      const name = create.name ?? "";
      if (containers.some((candidate) => !candidate.removed && candidate.name === name)) {
        throw dockerError(409, `container name ${JSON.stringify(name)} is already in use`);
      }
      const endpoints = create.NetworkingConfig?.EndpointsConfig;
      containers.push({
        id: NEW_ID,
        name,
        running: false,
        removed: false,
        networks: new Set(
          endpoints === undefined ? [] : Object.keys(endpoints as Record<string, unknown>),
        ),
        healthIndex: 0,
      });
      return makeHandle(NEW_ID);
    },
  } as unknown as Docker;

  return {
    docker,
    log,
    get createOptions() {
      return createOptions;
    },
    get newRemoved() {
      return containers.find((container) => container.id === NEW_ID)?.removed === true;
    },
    get removedRefs() {
      return [...removedRefs];
    },
    get containers() {
      return containers.map((container) => ({
        id: container.id,
        name: container.name,
        running: container.running,
        removed: container.removed,
        networks: [...container.networks],
      }));
    },
  };
}

describe("replaceControllerContainer", () => {
  it("replaces the managed container, preserving configuration and networks", async () => {
    const fake = createFakeDocker();
    let now = 0;

    await replaceControllerContainer({
      docker: fake.docker,
      containerName: "deployer-controller",
      targetImage: "ghcr.io/etienne-dldc/deployer:0.9.0",
      previousContainerName: "deployer-controller-previous",
      healthTimeoutMs: 100,
      healthPollMs: 10,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    });

    expect(fake.log).toEqual([
      "old.inspect",
      "old.stop",
      "old.rename:deployer-controller-previous",
      "network.disconnect:deployer-api:1111111111111111111111111111111111111111111111111111111111111111",
      "network.disconnect:extra-net:1111111111111111111111111111111111111111111111111111111111111111",
      "create",
      "network.connect:deployer-api:2222222222222222222222222222222222222222222222222222222222222222",
      "network.connect:extra-net:2222222222222222222222222222222222222222222222222222222222222222",
      "new.start",
      "new.inspect",
      "new.inspect",
      "old.remove",
    ]);
    expect(fake.removedRefs).toEqual([OLD_ID]);
    expect(fake.containers.find((container) => container.id === OLD_ID)).toMatchObject({
      name: "deployer-controller-previous",
      running: false,
      removed: true,
    });
    expect(fake.containers.find((container) => container.id === NEW_ID)).toMatchObject({
      name: "deployer-controller",
      running: true,
      removed: false,
    });

    const create = fake.createOptions;
    expect(create).toMatchObject({
      name: "deployer-controller",
      Image: "ghcr.io/etienne-dldc/deployer:0.9.0",
      User: "0:0",
      Env: ["DEPLOYER_TOKEN=secret", "DEPLOYER_DATA_DIR=/root/deployer-data", "PORT=8787"],
      Cmd: ["node", "dist/main.mjs"],
      WorkingDir: "/app",
      Labels: { "com.deployer.managed": "true", "org.example.label": "value" },
      ExposedPorts: { "8787/tcp": {} },
      StopSignal: "SIGTERM",
      StopTimeout: 30,
      HostConfig: {
        Binds: [
          "/var/run/docker.sock:/var/run/docker.sock",
          "/root/.docker:/root/.docker:ro",
          "/etc/deployer/token:/etc/deployer/token:ro",
          "/root/deployer-data:/root/deployer-data",
        ],
        Mounts: [{ Type: "bind", Source: "/extra", Target: "/extra", ReadOnly: true }],
        PortBindings: { "8787/tcp": [{ HostIp: "127.0.0.1", HostPort: "8787" }] },
        RestartPolicy: { Name: "unless-stopped", MaximumRetryCount: 0 },
        NetworkMode: "bridge",
        AutoRemove: false,
      },
      Healthcheck: { Test: ["CMD-SHELL", "true"], Retries: 3 },
    });
    expect(create?.NetworkingConfig).toBeUndefined();
  });

  it("attaches the primary user-defined network on create and keeps extra networks", async () => {
    const fake = createFakeDocker({ networkMode: "deployer-api", health: ["healthy"] });

    await replaceControllerContainer({
      docker: fake.docker,
      containerName: "deployer-controller",
      targetImage: "ghcr.io/etienne-dldc/deployer:0.9.0",
      healthTimeoutMs: 100,
      healthPollMs: 10,
      now: () => 0,
      sleep: async () => undefined,
    });

    expect(fake.createOptions?.NetworkingConfig).toEqual({
      EndpointsConfig: {
        "deployer-api": { Aliases: ["deployer-controller"] },
      },
    });
    expect(fake.log).toContain(
      "network.disconnect:deployer-api:1111111111111111111111111111111111111111111111111111111111111111",
    );
    expect(fake.log).toContain(
      "network.disconnect:extra-net:1111111111111111111111111111111111111111111111111111111111111111",
    );
    expect(fake.log).toContain(
      "network.connect:extra-net:2222222222222222222222222222222222222222222222222222222222222222",
    );
    expect(
      fake.log.filter(
        (entry) =>
          entry ===
          "network.connect:deployer-api:2222222222222222222222222222222222222222222222222222222222222222",
      ),
    ).toEqual([]);
    expect(fake.removedRefs).toEqual([OLD_ID]);
  });

  it("rolls back to the previous container when the replacement fails to start", async () => {
    const fake = createFakeDocker({ startNewError: new Error("boom") });

    const error = await replaceControllerContainer({
      docker: fake.docker,
      containerName: "deployer-controller",
      targetImage: "ghcr.io/etienne-dldc/deployer:0.9.0",
      previousContainerName: "deployer-controller-previous",
      healthTimeoutMs: 100,
      healthPollMs: 10,
      now: () => 0,
      sleep: async () => undefined,
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ControllerReplacementError);
    expect(error).toMatchObject({
      rolledBack: true,
      message: expect.stringContaining("boom"),
    });
    expect(fake.log).toEqual([
      "old.inspect",
      "old.stop",
      "old.rename:deployer-controller-previous",
      "network.disconnect:deployer-api:1111111111111111111111111111111111111111111111111111111111111111",
      "network.disconnect:extra-net:1111111111111111111111111111111111111111111111111111111111111111",
      "create",
      "network.connect:deployer-api:2222222222222222222222222222222222222222222222222222222222222222",
      "network.connect:extra-net:2222222222222222222222222222222222222222222222222222222222222222",
      "new.start",
      "new.remove",
      "old.rename:deployer-controller",
      "old.inspect",
      "old.start",
      "old.inspect",
      "network.connect:deployer-api:1111111111111111111111111111111111111111111111111111111111111111",
      "network.connect:extra-net:1111111111111111111111111111111111111111111111111111111111111111",
    ]);
    expect(fake.removedRefs).toEqual([NEW_ID]);
    expect(fake.newRemoved).toBe(true);
    expect(fake.log).not.toContain("old.remove");
    expect(fake.containers.find((container) => container.id === OLD_ID)).toMatchObject({
      name: "deployer-controller",
      running: true,
      removed: false,
    });
    expect(
      fake.containers
        .find((container) => container.id === OLD_ID)
        ?.networks.slice()
        .sort(),
    ).toEqual(["bridge", "deployer-api", "extra-net"]);
    expect(fake.containers.find((container) => container.id === NEW_ID)?.removed).toBe(true);
  });

  it("rolls back when the replacement never becomes healthy", async () => {
    const fake = createFakeDocker({ healthTimeout: true });
    let now = 0;

    const error = await replaceControllerContainer({
      docker: fake.docker,
      containerName: "deployer-controller",
      targetImage: "ghcr.io/etienne-dldc/deployer:0.9.0",
      previousContainerName: "deployer-controller-previous",
      healthTimeoutMs: 25,
      healthPollMs: 10,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ControllerReplacementError);
    expect(error).toMatchObject({
      rolledBack: true,
      message: expect.stringContaining("did not become healthy within 25ms"),
    });
    expect(fake.newRemoved).toBe(true);
    expect(fake.removedRefs).toEqual([NEW_ID]);
    expect(fake.log).toContain("new.remove");
    expect(fake.log).toContain("old.rename:deployer-controller");
    expect(fake.log).toContain("old.start");
    expect(fake.log).toContain(
      "network.connect:deployer-api:1111111111111111111111111111111111111111111111111111111111111111",
    );
    expect(fake.log).toContain(
      "network.connect:extra-net:1111111111111111111111111111111111111111111111111111111111111111",
    );
    expect(fake.log).not.toContain("old.remove");
    expect(fake.containers.find((container) => container.id === OLD_ID)).toMatchObject({
      name: "deployer-controller",
      running: true,
      removed: false,
    });
    expect(
      fake.containers
        .find((container) => container.id === OLD_ID)
        ?.networks.slice()
        .sort(),
    ).toEqual(["bridge", "deployer-api", "extra-net"]);
  });

  it("rolls back by ID when creation fails after rename freed the old name", async () => {
    const fake = createFakeDocker({ createError: new Error("create denied") });

    const error = await replaceControllerContainer({
      docker: fake.docker,
      containerName: "deployer-controller",
      targetImage: "ghcr.io/etienne-dldc/deployer:0.9.0",
      previousContainerName: "deployer-controller-previous",
      healthTimeoutMs: 100,
      healthPollMs: 10,
      now: () => 0,
      sleep: async () => undefined,
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ControllerReplacementError);
    expect(error).toMatchObject({
      rolledBack: true,
      message: expect.stringContaining("create denied"),
    });
    expect(fake.log).toEqual([
      "old.inspect",
      "old.stop",
      "old.rename:deployer-controller-previous",
      "network.disconnect:deployer-api:1111111111111111111111111111111111111111111111111111111111111111",
      "network.disconnect:extra-net:1111111111111111111111111111111111111111111111111111111111111111",
      "create",
      "old.rename:deployer-controller",
      "old.inspect",
      "old.start",
      "old.inspect",
      "network.connect:deployer-api:1111111111111111111111111111111111111111111111111111111111111111",
      "network.connect:extra-net:1111111111111111111111111111111111111111111111111111111111111111",
    ]);
    expect(fake.removedRefs).toEqual([]);
    expect(fake.log).not.toContain("new.remove");
    expect(fake.log).not.toContain("old.remove");
    expect(fake.containers.find((container) => container.id === NEW_ID)).toBeUndefined();
    expect(fake.containers.find((container) => container.id === OLD_ID)).toMatchObject({
      name: "deployer-controller",
      running: true,
      removed: false,
    });
  });

  it("does not touch the running container when create configuration is invalid", async () => {
    const fake = createFakeDocker({ networkMode: "container:other" });

    const error = await replaceControllerContainer({
      docker: fake.docker,
      containerName: "deployer-controller",
      targetImage: "ghcr.io/etienne-dldc/deployer:0.9.0",
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ControllerReplacementError);
    expect(error).toMatchObject({
      rolledBack: false,
      message: expect.stringContaining("container network mode"),
    });
    expect(fake.log).toEqual(["old.inspect"]);
    expect(fake.containers.find((container) => container.id === OLD_ID)).toMatchObject({
      name: "deployer-controller",
      running: true,
      removed: false,
    });
  });

  it("keeps the replacement but surfaces old-container cleanup failure", async () => {
    const fake = createFakeDocker({ removeOldError: dockerError(500, "cleanup failed") });

    const result = await replaceControllerContainer({
      docker: fake.docker,
      containerName: "deployer-controller",
      targetImage: "ghcr.io/etienne-dldc/deployer:0.9.0",
      healthTimeoutMs: 100,
      healthPollMs: 10,
      now: () => 0,
      sleep: async () => undefined,
    });
    expect(result).toMatchObject({
      containerId: NEW_ID,
      containerName: "deployer-controller",
      targetImage: "ghcr.io/etienne-dldc/deployer:0.9.0",
      previousContainerId: OLD_ID,
      previousContainerName: "deployer-controller-previous",
      previousCleanup: {
        removed: false,
        alreadyAbsent: false,
        ignoredConflict: false,
        error: expect.stringContaining("cleanup failed"),
      },
    });
    expect(fake.log).toContain("old.remove");
    expect(fake.log).not.toContain("new.remove");
    expect(fake.log).not.toContain("old.start");
    expect(fake.removedRefs).toEqual([OLD_ID]);
    expect(fake.containers.find((container) => container.id === NEW_ID)).toMatchObject({
      name: "deployer-controller",
      running: true,
      removed: false,
    });
    expect(fake.containers.find((container) => container.id === OLD_ID)?.removed).toBe(false);
  });

  it("defers old-container cleanup and can roll back the verified replacement by IDs", async () => {
    const fake = createFakeDocker();
    const result = await replaceControllerContainer({
      docker: fake.docker,
      containerName: "deployer-controller",
      targetImage: "ghcr.io/etienne-dldc/deployer:0.9.0",
      previousContainerName: "deployer-controller-previous",
      healthTimeoutMs: 100,
      healthPollMs: 10,
      now: () => 0,
      sleep: async () => undefined,
      deferPreviousCleanup: true,
    });

    expect(result).toMatchObject({
      containerId: NEW_ID,
      containerName: "deployer-controller",
      targetImage: "ghcr.io/etienne-dldc/deployer:0.9.0",
      previousContainerId: OLD_ID,
      previousContainerName: "deployer-controller-previous",
      previousCleanup: null,
    });
    expect(fake.containers.find((container) => container.id === OLD_ID)).toMatchObject({
      name: "deployer-controller-previous",
      running: false,
      removed: false,
    });
    expect(fake.log).not.toContain("old.remove");

    await result.rollback();
    expect(fake.log).toContain("new.remove");
    expect(fake.log).toContain("old.rename:deployer-controller");
    expect(fake.log).toContain("old.start");
    expect(fake.containers.find((container) => container.id === OLD_ID)).toMatchObject({
      name: "deployer-controller",
      running: true,
      removed: false,
    });
    expect(fake.containers.find((container) => container.id === NEW_ID)?.removed).toBe(true);
    expect(fake.removedRefs).toContain(NEW_ID);
    expect(fake.log).not.toContain("old.remove");

    const cleanup = await result.cleanupPrevious();
    expect(cleanup).toMatchObject({ removed: true, error: null });
    expect(fake.containers.find((container) => container.id === OLD_ID)?.removed).toBe(true);
  });

  it("treats a duplicate deferred cleanup as already absent", async () => {
    const fake = createFakeDocker();
    const result = await replaceControllerContainer({
      docker: fake.docker,
      containerName: "deployer-controller",
      targetImage: "ghcr.io/etienne-dldc/deployer:0.9.0",
      healthTimeoutMs: 100,
      healthPollMs: 10,
      now: () => 0,
      sleep: async () => undefined,
      deferPreviousCleanup: true,
    });

    const first = await result.cleanupPrevious();
    const second = await result.cleanupPrevious();
    expect(first).toMatchObject({ removed: true, alreadyAbsent: false, error: null });
    expect(second).toMatchObject({ removed: false, alreadyAbsent: true, error: null });
    expect(fake.removedRefs).toEqual([OLD_ID]);
  });
});
