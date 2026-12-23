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

function dockerError(statusCode: number, message: string): Error {
  return Object.assign(new Error(message), { statusCode, json: { message } });
}

function createFakeDocker(options: FakeDockerOptions = {}) {
  const log: string[] = [];
  let oldRunning = true;
  const oldNetworks = new Set(["bridge", "deployer-api", "extra-net"]);
  const newNetworks = new Set<string>();
  const healthSequence = options.health ?? ["starting", "healthy"];
  let healthIndex = 0;
  let createOptions: Docker.ContainerCreateOptions | undefined;
  let newStarted = false;
  let newRemoved = false;

  const oldInspect = (): Docker.ContainerInspectInfo =>
    ({
      Id: OLD_ID,
      State: { Running: oldRunning, Status: oldRunning ? "running" : "exited", ExitCode: 0 },
      Config: {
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
      },
      HostConfig: {
        Binds: [
          "/var/run/docker.sock:/var/run/docker.sock",
          "/root/.docker:/root/.docker:ro",
          "/root/deployer-data:/root/deployer-data",
        ],
        Mounts: [{ Type: "bind", Source: "/extra", Target: "/extra", ReadOnly: true }],
        PortBindings: { "8787/tcp": [{ HostIp: "127.0.0.1", HostPort: "8787" }] },
        RestartPolicy: { Name: "unless-stopped", MaximumRetryCount: 0 },
        NetworkMode: options.networkMode ?? "bridge",
        AutoRemove: false,
      },
      NetworkSettings: {
        Networks: {
          ...(oldNetworks.has("bridge") ? { bridge: { Aliases: null } } : {}),
          ...(oldNetworks.has("deployer-api")
            ? {
                "deployer-api": {
                  Aliases: ["deployer-controller", OLD_SHORT, OLD_ID],
                },
              }
            : {}),
          ...(oldNetworks.has("extra-net")
            ? { "extra-net": { Aliases: ["controller-extra"] } }
            : {}),
        },
      },
    }) as unknown as Docker.ContainerInspectInfo;

  const oldContainer: Docker.Container = {
    id: OLD_ID,
    inspect: async () => {
      log.push("old.inspect");
      return oldInspect();
    },
    stop: async () => {
      log.push("old.stop");
      oldRunning = false;
    },
    rename: async (renameOptions: unknown) => {
      const name = (renameOptions as { name: string }).name;
      log.push(`old.rename:${name}`);
    },
    start: async () => {
      log.push("old.start");
      oldRunning = true;
    },
    remove: async () => {
      log.push("old.remove");
      if (options.removeOldError !== undefined) throw options.removeOldError;
    },
  } as unknown as Docker.Container;

  const newContainer: Docker.Container = {
    id: NEW_ID,
    start: async () => {
      log.push("new.start");
      if (options.startNewError !== undefined) throw options.startNewError;
      newStarted = true;
    },
    inspect: async () => {
      log.push("new.inspect");
      const status = healthSequence[Math.min(healthIndex, healthSequence.length - 1)];
      healthIndex += 1;
      return {
        Id: NEW_ID,
        State: {
          Running: newStarted,
          Status: newStarted ? "running" : "created",
          ExitCode: 0,
          Health:
            status === undefined
              ? undefined
              : {
                  Status: options.healthTimeout === true ? "starting" : status,
                  FailingStreak: 0,
                  Log: [],
                },
        },
      } as unknown as Docker.ContainerInspectInfo;
    },
    remove: async () => {
      log.push("new.remove");
      newRemoved = true;
      newNetworks.clear();
    },
  } as unknown as Docker.Container;

  const docker = {
    getContainer: (name: string) => {
      expect(name).toBe("deployer-controller");
      return oldContainer;
    },
    getNetwork: (name: string) => ({
      disconnect: async (disconnectOptions: { Container: string }) => {
        log.push(`network.disconnect:${name}:${disconnectOptions.Container}`);
        if (disconnectOptions.Container === OLD_ID) oldNetworks.delete(name);
      },
      connect: async (connectOptions: { Container: string; EndpointConfig?: unknown }) => {
        log.push(`network.connect:${name}:${connectOptions.Container}`);
        if (connectOptions.Container === OLD_ID) oldNetworks.add(name);
        if (connectOptions.Container === NEW_ID) newNetworks.add(name);
      },
    }),
    createContainer: async (create: Docker.ContainerCreateOptions) => {
      log.push("create");
      createOptions = create;
      if (options.createError !== undefined) throw options.createError;
      return newContainer;
    },
  } as unknown as Docker;

  return {
    docker,
    log,
    get createOptions() {
      return createOptions;
    },
    get newRemoved() {
      return newRemoved;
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
    expect(fake.newRemoved).toBe(true);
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
    expect(fake.log).toContain("old.start");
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
  });

  it("keeps the replacement when only old-container cleanup fails", async () => {
    const fake = createFakeDocker({ removeOldError: dockerError(500, "cleanup failed") });

    await expect(
      replaceControllerContainer({
        docker: fake.docker,
        containerName: "deployer-controller",
        targetImage: "ghcr.io/etienne-dldc/deployer:0.9.0",
        healthTimeoutMs: 100,
        healthPollMs: 10,
        now: () => 0,
        sleep: async () => undefined,
      }),
    ).resolves.toBeUndefined();
    expect(fake.log).toContain("old.remove");
    expect(fake.log).not.toContain("new.remove");
    expect(fake.log).not.toContain("old.start");
  });
});
