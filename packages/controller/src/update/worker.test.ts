import { Readable } from "node:stream";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Docker from "dockerode";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DockerAuthStore } from "../docker/auth.ts";
import {
  ControllerReplacementError,
  type PreviousContainerCleanupResult,
  type ReplaceControllerOptions,
  type ReplaceControllerResult,
} from "./replace.ts";
import { UpdateStore } from "./store.ts";
import { loadUpdateWorkerConfig, runUpdateWorker } from "./worker.ts";

const NEW_ID = "2222222222222222222222222222222222222222222222222222222222222222";
const OLD_ID = "1111111111111111111111111111111111111111111111111111111111111111";
const HELPER_ID = "helper-container-id";
const TARGET_IMAGE = "ghcr.io/etienne-dldc/deployer:0.9.0";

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

function healthyController(overrides: Record<string, unknown> = {}) {
  return {
    Id: NEW_ID,
    Name: "/deployer-controller",
    State: {
      Running: true,
      Status: "running",
      ExitCode: 0,
      Health: { Status: "healthy", FailingStreak: 0, Log: [] },
    },
    Config: { Image: TARGET_IMAGE },
    ...overrides,
  } as unknown as Docker.ContainerInspectInfo;
}

interface FakeDockerOptions {
  pullError?: Error;
  controller?: Docker.ContainerInspectInfo | Error;
  helperInspectError?: Error;
  helperRemoveError?: Error;
  helperId?: string;
}

function createFakeDocker(options: FakeDockerOptions = {}) {
  const pulled: Array<{ ref: string; auth: unknown }> = [];
  const removed: string[] = [];
  const inspected: string[] = [];
  const helperId = options.helperId ?? HELPER_ID;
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
    getContainer: (ref: string) => ({
      inspect: async () => {
        inspected.push(ref);
        if (ref === "deployer-update-update-1" || ref === helperId) {
          if (options.helperInspectError !== undefined) throw options.helperInspectError;
          return { Id: helperId } as Docker.ContainerInspectInfo;
        }
        if (options.controller instanceof Error) throw options.controller;
        return options.controller ?? healthyController();
      },
      remove: async () => {
        removed.push(ref);
        if (
          options.helperRemoveError !== undefined &&
          (ref === helperId || ref === "deployer-update-update-1")
        ) {
          throw options.helperRemoveError;
        }
      },
    }),
  };
  return { docker: docker as unknown as Docker, pulled, removed, inspected };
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

function createReplacement(
  options: {
    cleanupError?: string;
    rollbackError?: Error;
  } = {},
) {
  const cleanupPrevious = vi.fn(async (): Promise<PreviousContainerCleanupResult> => ({
    removed: true,
    alreadyAbsent: false,
    ignoredConflict: false,
    error: options.cleanupError ?? null,
  }));
  const rollback = vi.fn(async (): Promise<void> => {
    if (options.rollbackError !== undefined) throw options.rollbackError;
  });
  const result: ReplaceControllerResult = {
    containerId: NEW_ID,
    containerName: "deployer-controller",
    targetImage: TARGET_IMAGE,
    previousContainerId: OLD_ID,
    previousContainerName: "deployer-controller-previous-update-1",
    previousCleanup: null,
    cleanupPrevious,
    rollback,
  };
  return { result, cleanupPrevious, rollback };
}

describe("update worker", () => {
  it("pulls the validated trusted release, replaces, verifies, cleans up and persists success", async () => {
    const fakeDocker = createFakeDocker();
    const auth = authStore();
    const replacement = createReplacement();
    const replace = vi.fn(async (_options: ReplaceControllerOptions) => replacement.result);
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const result = await runUpdateWorker({
      env: envFor(),
      docker: fakeDocker.docker,
      dockerAuth: auth.dockerAuth,
      store,
      replace,
      now: () => Date.parse("2026-02-01T00:01:00.000Z"),
    });
    errorLog.mockRestore();

    expect(result).toEqual({ ok: true, error: null, rolledBack: false, warning: null });
    expect(fakeDocker.pulled).toEqual([
      {
        ref: TARGET_IMAGE,
        auth: { username: "user", password: "secret", serveraddress: "ghcr.io" },
      },
    ]);
    expect(auth.images).toEqual([TARGET_IMAGE]);
    expect(replace).toHaveBeenCalledWith(
      expect.objectContaining({
        docker: fakeDocker.docker,
        containerName: "deployer-controller",
        targetImage: TARGET_IMAGE,
        previousContainerName: "deployer-controller-previous-update-1",
        healthTimeoutMs: 5000,
        healthPollMs: 50,
        deferPreviousCleanup: true,
      }),
    );
    expect(fakeDocker.inspected).toContain(NEW_ID);
    expect(replacement.cleanupPrevious).toHaveBeenCalledTimes(1);
    expect(replacement.rollback).not.toHaveBeenCalled();
    await expect(store.read()).resolves.toMatchObject({
      status: "succeeded",
      updateId: "update-1",
      finishedAt: "2026-02-01T00:01:00.000Z",
      error: null,
      rolledBack: false,
    });
    expect(fakeDocker.removed).toEqual([HELPER_ID]);
  });

  it("persists failure and rollback when replacement fails", async () => {
    const fakeDocker = createFakeDocker();
    const replace = vi.fn(async () => {
      throw new ControllerReplacementError("replacement unhealthy; rolled back", true);
    });
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const result = await runUpdateWorker({
      env: envFor(),
      docker: fakeDocker.docker,
      dockerAuth: authStore().dockerAuth,
      store,
      replace,
      now: () => Date.parse("2026-02-01T00:01:00.000Z"),
    });
    errorLog.mockRestore();

    expect(result).toEqual({
      ok: false,
      error: "replacement unhealthy; rolled back",
      rolledBack: true,
      warning: null,
    });
    await expect(store.read()).resolves.toMatchObject({
      status: "failed",
      updateId: "update-1",
      error: "replacement unhealthy; rolled back",
      rolledBack: true,
    });
    expect(fakeDocker.removed).toEqual([HELPER_ID]);
  });

  it("does not touch the controller when pulling the target image fails", async () => {
    const fakeDocker = createFakeDocker({ pullError: new Error("registry denied") });
    const replace = vi.fn(async () => createReplacement().result);
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const result = await runUpdateWorker({
      env: envFor(),
      docker: fakeDocker.docker,
      dockerAuth: authStore().dockerAuth,
      store,
      replace,
    });
    errorLog.mockRestore();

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
    expect(fakeDocker.removed).toEqual([HELPER_ID]);
  });

  it.each([
    ["missing", dockerError(404, "No such container"), /could not inspect replacement/],
    [
      "stopped",
      healthyController({
        State: { Running: false, Status: "exited", ExitCode: 1 },
      }),
      /is not running/,
    ],
    [
      "wrong ID",
      healthyController({ Id: "3333333333333333333333333333333333333333333333333333333333333333" }),
      /identity mismatch/,
    ],
    [
      "wrong image",
      healthyController({ Config: { Image: "ghcr.io/etienne-dldc/deployer:0.8.0" } }),
      /image mismatch/,
    ],
    [
      "unhealthy",
      healthyController({
        State: {
          Running: true,
          Status: "running",
          Health: { Status: "unhealthy", FailingStreak: 1, Log: [] },
        },
      }),
      /is not healthy/,
    ],
  ])(
    "does not report success when post-replacement verification fails (%s)",
    async (_name, controller, expectedError) => {
      const fakeDocker = createFakeDocker({ controller });
      const replacement = createReplacement();
      const replace = vi.fn(async () => replacement.result);
      const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);

      const result = await runUpdateWorker({
        env: envFor(),
        docker: fakeDocker.docker,
        dockerAuth: authStore().dockerAuth,
        store,
        replace,
        now: () => Date.parse("2026-02-01T00:01:00.000Z"),
      });
      errorLog.mockRestore();

      expect(result).toMatchObject({
        ok: false,
        rolledBack: true,
        error: expect.stringMatching(expectedError),
      });
      expect(replacement.rollback).toHaveBeenCalledTimes(1);
      expect(replacement.cleanupPrevious).not.toHaveBeenCalled();
      await expect(store.read()).resolves.toMatchObject({
        status: "failed",
        updateId: "update-1",
        rolledBack: true,
        error: expect.stringMatching(expectedError),
      });
      expect(fakeDocker.removed).toEqual([HELPER_ID]);
    },
  );

  it("reports rollback failure when verification fails and recovery cannot restore the old container", async () => {
    const fakeDocker = createFakeDocker({ controller: dockerError(404, "No such container") });
    const replacement = createReplacement({ rollbackError: new Error("restore denied") });
    const replace = vi.fn(async () => replacement.result);
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const result = await runUpdateWorker({
      env: envFor(),
      docker: fakeDocker.docker,
      dockerAuth: authStore().dockerAuth,
      store,
      replace,
    });
    errorLog.mockRestore();

    expect(result).toMatchObject({
      ok: false,
      rolledBack: false,
      error: expect.stringContaining("rollback failed: restore denied"),
    });
    await expect(store.read()).resolves.toMatchObject({
      status: "failed",
      rolledBack: false,
      error: expect.stringContaining("rollback failed: restore denied"),
    });
  });

  it("still succeeds when verified replacement cleanup of the old container fails, but surfaces a warning", async () => {
    const fakeDocker = createFakeDocker();
    const replacement = createReplacement({ cleanupError: "cleanup denied" });
    const replace = vi.fn(async () => replacement.result);
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const result = await runUpdateWorker({
      env: envFor(),
      docker: fakeDocker.docker,
      dockerAuth: authStore().dockerAuth,
      store,
      replace,
    });
    expect(errorLog).toHaveBeenCalled();
    errorLog.mockRestore();

    expect(result).toMatchObject({
      ok: true,
      error: null,
      rolledBack: false,
      warning: expect.stringContaining("cleanup denied"),
    });
    expect(replacement.rollback).not.toHaveBeenCalled();
    await expect(store.read()).resolves.toMatchObject({
      status: "succeeded",
      rolledBack: false,
      error: expect.stringContaining("cleanup denied"),
    });
  });

  it.each([404, 409])(
    "ignores duplicate helper self-removal %s from AutoRemove racing cleanup",
    async (statusCode) => {
      const fakeDocker = createFakeDocker({
        helperRemoveError: dockerError(statusCode, "helper already removed"),
      });
      const replacement = createReplacement();
      const replace = vi.fn(async () => replacement.result);
      const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);

      const result = await runUpdateWorker({
        env: envFor({ DEPLOYER_UPDATE_HELPER_ID: HELPER_ID }),
        docker: fakeDocker.docker,
        dockerAuth: authStore().dockerAuth,
        store,
        replace,
      });
      errorLog.mockRestore();

      expect(result).toEqual({ ok: true, error: null, rolledBack: false, warning: null });
      expect(fakeDocker.removed).toEqual([HELPER_ID]);
      expect(errorLog).not.toHaveBeenCalled();
    },
  );

  it("surfaces unexpected helper cleanup failure as a warning after persisting the outcome", async () => {
    const fakeDocker = createFakeDocker({
      helperRemoveError: dockerError(500, "daemon refused removal"),
    });
    const replacement = createReplacement();
    const replace = vi.fn(async () => replacement.result);
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const result = await runUpdateWorker({
      env: envFor({ DEPLOYER_UPDATE_HELPER_ID: HELPER_ID }),
      docker: fakeDocker.docker,
      dockerAuth: authStore().dockerAuth,
      store,
      replace,
    });
    expect(errorLog).toHaveBeenCalled();
    errorLog.mockRestore();

    expect(result).toMatchObject({
      ok: true,
      error: null,
      warning: expect.stringContaining("daemon refused removal"),
    });
    await expect(store.read()).resolves.toMatchObject({ status: "succeeded" });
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
      helperId: null,
      healthTimeoutMs: 5000,
      healthPollMs: 50,
    });
    expect(loadUpdateWorkerConfig(envFor({ DEPLOYER_UPDATE_HELPER_ID: HELPER_ID }))).toMatchObject({
      helperId: HELPER_ID,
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
