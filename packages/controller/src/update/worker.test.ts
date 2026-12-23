import { Readable } from "node:stream";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Docker from "dockerode";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DockerAuthStore } from "../docker/auth.ts";
import { ControllerReplacementError, type ReplaceControllerOptions } from "./replace.ts";
import { UpdateStore } from "./store.ts";
import { loadUpdateWorkerConfig, runUpdateWorker } from "./worker.ts";

let directory: string;
let store: UpdateStore;
let configPath: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "deployer-update-worker-"));
  store = new UpdateStore(directory);
  configPath = join(directory, "docker", "config.json");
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

function createFakeDocker(options: { pullError?: Error } = {}) {
  const pulled: Array<{ ref: string; auth: unknown }> = [];
  const removed: string[] = [];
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
    getContainer: (name: string) => ({
      remove: async () => {
        removed.push(name);
      },
    }),
  };
  return { docker: docker as unknown as Docker, pulled, removed };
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

describe("update worker", () => {
  it("pulls the validated trusted release, replaces the controller, persists success and cleans up", async () => {
    const fakeDocker = createFakeDocker();
    const auth = authStore();
    const replace = vi.fn(async (_options: ReplaceControllerOptions) => undefined);

    const result = await runUpdateWorker({
      env: envFor(),
      docker: fakeDocker.docker,
      dockerAuth: auth.dockerAuth,
      store,
      replace,
      now: () => Date.parse("2026-02-01T00:01:00.000Z"),
    });

    expect(result).toEqual({ ok: true, error: null, rolledBack: false });
    expect(fakeDocker.pulled).toEqual([
      {
        ref: "ghcr.io/etienne-dldc/deployer:0.9.0",
        auth: { username: "user", password: "secret", serveraddress: "ghcr.io" },
      },
    ]);
    expect(auth.images).toEqual(["ghcr.io/etienne-dldc/deployer:0.9.0"]);
    expect(replace).toHaveBeenCalledWith(
      expect.objectContaining({
        docker: fakeDocker.docker,
        containerName: "deployer-controller",
        targetImage: "ghcr.io/etienne-dldc/deployer:0.9.0",
        previousContainerName: "deployer-controller-previous-update-1",
        healthTimeoutMs: 5000,
        healthPollMs: 50,
      }),
    );
    await expect(store.read()).resolves.toMatchObject({
      status: "succeeded",
      updateId: "update-1",
      finishedAt: "2026-02-01T00:01:00.000Z",
      error: null,
      rolledBack: false,
    });
    expect(fakeDocker.removed).toEqual(["deployer-update-update-1"]);
  });

  it("persists failure and rollback when replacement fails", async () => {
    const fakeDocker = createFakeDocker();
    const replace = vi.fn(async () => {
      throw new ControllerReplacementError("replacement unhealthy; rolled back", true);
    });

    const result = await runUpdateWorker({
      env: envFor(),
      docker: fakeDocker.docker,
      dockerAuth: authStore().dockerAuth,
      store,
      replace,
      now: () => Date.parse("2026-02-01T00:01:00.000Z"),
    });

    expect(result).toEqual({
      ok: false,
      error: "replacement unhealthy; rolled back",
      rolledBack: true,
    });
    await expect(store.read()).resolves.toMatchObject({
      status: "failed",
      updateId: "update-1",
      error: "replacement unhealthy; rolled back",
      rolledBack: true,
    });
    expect(fakeDocker.removed).toEqual(["deployer-update-update-1"]);
  });

  it("does not touch the controller when pulling the target image fails", async () => {
    const fakeDocker = createFakeDocker({ pullError: new Error("registry denied") });
    const replace = vi.fn(async () => undefined);

    const result = await runUpdateWorker({
      env: envFor(),
      docker: fakeDocker.docker,
      dockerAuth: authStore().dockerAuth,
      store,
      replace,
    });

    expect(result).toMatchObject({
      ok: false,
      rolledBack: false,
      error: expect.stringContaining("failed to pull image"),
    });
    expect(replace).not.toHaveBeenCalled();
    await expect(store.read()).resolves.toMatchObject({
      status: "failed",
      rolledBack: false,
      error: expect.stringContaining("registry denied"),
    });
    expect(fakeDocker.removed).toEqual(["deployer-update-update-1"]);
  });

  it("validates helper environment configuration", () => {
    const config = loadUpdateWorkerConfig(envFor());
    expect(config).toMatchObject({
      rootDir: directory,
      updateId: "update-1",
      targetVersion: "0.9.0",
      fromVersion: "0.8.0",
      containerName: "deployer-controller",
      helperName: "deployer-update-update-1",
      healthTimeoutMs: 5000,
      healthPollMs: 50,
    });
    expect(() => loadUpdateWorkerConfig(envFor({ DEPLOYER_UPDATE_ID: "" }))).toThrow(
      /DEPLOYER_UPDATE_ID is required/,
    );
    expect(() =>
      loadUpdateWorkerConfig(envFor({ DEPLOYER_UPDATE_TARGET_VERSION: "latest" })),
    ).toThrow(/invalid target version/);
    expect(() =>
      loadUpdateWorkerConfig(envFor({ DEPLOYER_UPDATE_HEALTH_TIMEOUT_MS: "0" })),
    ).toThrow(/Invalid DEPLOYER_UPDATE_HEALTH_TIMEOUT_MS/);
  });
});
