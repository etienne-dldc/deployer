import { Readable } from "node:stream";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Docker from "dockerode";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DockerAuthStore } from "../docker/auth.ts";
import { runUpdateBootstrap } from "./bootstrap.ts";
import { UpdateStore } from "./store.ts";

const STAGE1_ID = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const TARGET_HELPER_ID = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const TARGET_IMAGE = "ghcr.io/etienne-dldc/deployer:0.9.0";

let directory: string;
let store: UpdateStore;
let dockerConfigDir: string;
let configPath: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "deployer-update-bootstrap-"));
  store = new UpdateStore(directory);
  dockerConfigDir = join(directory, "docker");
  await mkdir(dockerConfigDir, { recursive: true });
  configPath = join(dockerConfigDir, "config.json");
  await store.begin({
    updateId: "update-1",
    fromVersion: "0.8.0",
    toVersion: "0.9.0",
    startedAt: "2026-02-01T00:00:00.000Z",
  });
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

function dockerError(statusCode: number, message: string): Error {
  return Object.assign(new Error(message), { statusCode, json: { message } });
}

function envFor(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    DEPLOYER_DATA_DIR: directory,
    DOCKER_SOCKET: "/var/run/docker.sock",
    DEPLOYER_DOCKER_CONFIG: configPath,
    DEPLOYER_UPDATE_ID: "update-1",
    DEPLOYER_UPDATE_TARGET_VERSION: "0.9.0",
    DEPLOYER_UPDATE_FROM_VERSION: "0.8.0",
    DEPLOYER_UPDATE_CONTAINER_NAME: "deployer-controller",
    DEPLOYER_UPDATE_HELPER_NAME: "deployer-update-update-1",
    DEPLOYER_UPDATE_HEALTH_TIMEOUT_MS: "5000",
    DEPLOYER_UPDATE_HEALTH_POLL_MS: "50",
    ...overrides,
  };
}

interface FakeDockerOptions {
  pullError?: Error;
  createError?: Error;
  startError?: Error;
  removeError?: Error;
  selfInspectError?: Error;
}

function createFakeDocker(options: FakeDockerOptions = {}) {
  const pulled: Array<{ ref: string; auth: unknown }> = [];
  const created: Docker.ContainerCreateOptions[] = [];
  const started: string[] = [];
  const removed: string[] = [];
  const inspected: string[] = [];
  const selfInfo = {
    Id: STAGE1_ID,
    State: { Running: true, Status: "running" },
    Config: { Image: "ghcr.io/etienne-dldc/deployer:0.8.0" },
    HostConfig: {
      Binds: ["/data:/data"],
      Mounts: [],
      NetworkMode: "none",
      AutoRemove: true,
    },
  } as unknown as Docker.ContainerInspectInfo;

  const docker = {
    async pull(
      ref: string,
      _options: unknown,
      _callback: unknown,
      auth: unknown,
    ): Promise<Readable> {
      pulled.push({ ref, auth });
      if (options.pullError !== undefined) throw options.pullError;
      return Readable.from(['{"status":"ok"}\n']);
    },
    createContainer: async (create: Docker.ContainerCreateOptions) => {
      created.push(create);
      if (options.createError !== undefined) throw options.createError;
      return {
        id: TARGET_HELPER_ID,
      };
    },
    getContainer: (ref: string) => ({
      inspect: async () => {
        inspected.push(ref);
        if (ref === "deployer-update-update-1" || ref === STAGE1_ID) {
          if (options.selfInspectError !== undefined) throw options.selfInspectError;
          return selfInfo;
        }
        return { Id: ref } as Docker.ContainerInspectInfo;
      },
      start: async () => {
        started.push(ref);
        if (options.startError !== undefined) throw options.startError;
      },
      remove: async () => {
        removed.push(ref);
        if (options.removeError !== undefined) throw options.removeError;
      },
    }),
  };
  return { docker: docker as unknown as Docker, pulled, created, started, removed, inspected };
}

function authStore(): { dockerAuth: DockerAuthStore; images: string[] } {
  const images: string[] = [];
  const auth = { username: "user", password: "secret", serveraddress: "ghcr.io" };
  return {
    images,
    dockerAuth: {
      authForImage(image) {
        images.push(image);
        return auth;
      },
      authenticate: () => undefined,
    },
  };
}

describe("update bootstrap helper", () => {
  it("pulls the target image and launches the target image's update-worker without writing success", async () => {
    const fake = createFakeDocker();
    const auth = authStore();

    const result = await runUpdateBootstrap({
      env: envFor(),
      docker: fake.docker,
      dockerAuth: auth.dockerAuth,
      store,
      now: () => Date.parse("2026-02-01T00:00:30.000Z"),
    });

    expect(result).toEqual({
      ok: true,
      error: null,
      warning: null,
      targetContainerId: TARGET_HELPER_ID,
    });
    expect(fake.pulled).toEqual([
      {
        ref: TARGET_IMAGE,
        auth: { username: "user", password: "secret", serveraddress: "ghcr.io" },
      },
    ]);
    expect(auth.images).toEqual([TARGET_IMAGE]);
    expect(fake.created).toHaveLength(1);
    const create = fake.created[0]!;
    expect(create).toMatchObject({
      name: "deployer-update-update-1-target",
      Image: TARGET_IMAGE,
      Entrypoint: ["node"],
      Cmd: ["dist/main.mjs", "update-worker"],
      Labels: {
        "com.deployer.update": "true",
        "com.deployer.update.id": "update-1",
      },
    });
    expect(create.Env).toEqual([
      `DEPLOYER_DATA_DIR=${directory}`,
      "DOCKER_SOCKET=/var/run/docker.sock",
      `DEPLOYER_DOCKER_CONFIG=${configPath}`,
      "DEPLOYER_UPDATE_ID=update-1",
      "DEPLOYER_UPDATE_TARGET_VERSION=0.9.0",
      "DEPLOYER_UPDATE_FROM_VERSION=0.8.0",
      "DEPLOYER_UPDATE_CONTAINER_NAME=deployer-controller",
      "DEPLOYER_UPDATE_HELPER_NAME=deployer-update-update-1-target",
      "DEPLOYER_UPDATE_HEALTH_TIMEOUT_MS=5000",
      "DEPLOYER_UPDATE_HEALTH_POLL_MS=50",
    ]);
    expect(create.HostConfig).toMatchObject({
      Binds: [
        "/data:/data",
        "/var/run/docker.sock:/var/run/docker.sock:rw",
        `${directory}:${directory}:rw`,
        `${dockerConfigDir}:${dockerConfigDir}:ro`,
      ],
      NetworkMode: "none",
      AutoRemove: true,
      RestartPolicy: { Name: "no" },
    });
    expect(fake.started).toEqual([TARGET_HELPER_ID]);
    expect(fake.removed).toEqual([STAGE1_ID]);
    // Only the target worker may write the terminal success state.
    await expect(store.read()).resolves.toMatchObject({
      status: "updating",
      updateId: "update-1",
      finishedAt: null,
    });
  });

  it("persists failure and does not create a target helper when pulling fails", async () => {
    const fake = createFakeDocker({ pullError: new Error("registry denied") });
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const result = await runUpdateBootstrap({
      env: envFor(),
      docker: fake.docker,
      dockerAuth: authStore().dockerAuth,
      store,
      now: () => Date.parse("2026-02-01T00:00:30.000Z"),
    });
    errorLog.mockRestore();

    expect(result).toMatchObject({
      ok: false,
      targetContainerId: null,
      error: expect.stringContaining("failed to pull image"),
    });
    expect(fake.created).toEqual([]);
    expect(fake.started).toEqual([]);
    await expect(store.read()).resolves.toMatchObject({
      status: "failed",
      updateId: "update-1",
      rolledBack: false,
      error: expect.stringContaining("registry denied"),
    });
    expect(fake.removed).toEqual([STAGE1_ID]);
  });

  it("removes a created target helper and persists failure when starting it fails", async () => {
    const fake = createFakeDocker({ startError: new Error("start denied") });
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const result = await runUpdateBootstrap({
      env: envFor(),
      docker: fake.docker,
      dockerAuth: authStore().dockerAuth,
      store,
      now: () => Date.parse("2026-02-01T00:00:30.000Z"),
    });
    errorLog.mockRestore();

    expect(result).toMatchObject({
      ok: false,
      targetContainerId: TARGET_HELPER_ID,
      error: expect.stringContaining("could not launch target update helper: start denied"),
    });
    expect(fake.removed).toEqual([TARGET_HELPER_ID, STAGE1_ID]);
    await expect(store.read()).resolves.toMatchObject({
      status: "failed",
      rolledBack: false,
      error: expect.stringContaining("start denied"),
    });
  });

  it("reports cleanup failure of the target helper without hiding the launch error", async () => {
    const fake = createFakeDocker({
      startError: new Error("start denied"),
      removeError: dockerError(500, "remove denied"),
    });
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const result = await runUpdateBootstrap({
      env: envFor(),
      docker: fake.docker,
      dockerAuth: authStore().dockerAuth,
      store,
    });
    errorLog.mockRestore();

    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining("remove denied"),
    });
    expect(result.error).toContain("start denied");
    await expect(store.read()).resolves.toMatchObject({
      status: "failed",
      error: expect.stringContaining("remove denied"),
    });
  });
});
