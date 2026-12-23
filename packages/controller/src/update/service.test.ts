import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Docker from "dockerode";
import { afterEach, describe, expect, it, vi } from "vitest";
import { UpdateConflictError, UpdateLaunchError, UpdateUnavailableError } from "./errors.ts";
import type { ReleaseCheckOutcome, ReleaseChecker } from "./registry.ts";
import {
  createUpdateService,
  type UpdateServiceConfig,
  type UpdateServiceOptions,
} from "./service.ts";
import { UpdateStore } from "./store.ts";

const MANAGED_ID = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const MANAGED_HOSTNAME = MANAGED_ID.slice(0, 12);
const oldDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    oldDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

function dockerError(statusCode: number, message: string): Error {
  return Object.assign(new Error(message), { statusCode, json: { message } });
}

function managedInspect(overrides: Partial<Docker.ContainerInspectInfo> = {}) {
  return {
    Id: MANAGED_ID,
    State: { Running: true, Status: "running" },
    Config: {
      Image: "ghcr.io/etienne-dldc/deployer:0.8.0",
      Hostname: MANAGED_HOSTNAME,
      Labels: { "com.deployer.managed": "true" },
    },
    HostConfig: {
      Binds: ["/data:/data"],
      Mounts: [{ Type: "volume", Source: "cache", Target: "/cache" }],
      RestartPolicy: { Name: "unless-stopped" },
    },
    ...overrides,
  } as unknown as Docker.ContainerInspectInfo;
}

interface FakeDockerOptions {
  inspect?: () => Promise<Docker.ContainerInspectInfo>;
  createError?: Error;
  startHelperError?: Error;
  helpers?: Docker.ContainerInfo[];
  listError?: Error;
}

function createFakeDocker(options: FakeDockerOptions = {}) {
  const calls = {
    inspected: [] as string[],
    created: [] as Docker.ContainerCreateOptions[],
    helperStarted: 0,
    removed: [] as string[],
    listFilters: [] as Docker.ContainerListOptions[],
  };

  const docker = {
    getContainer: (name: string) => ({
      inspect: async () => {
        calls.inspected.push(name);
        if (options.inspect !== undefined) return await options.inspect();
        return managedInspect();
      },
      remove: async () => {
        calls.removed.push(name);
      },
    }),
    createContainer: async (create: Docker.ContainerCreateOptions) => {
      calls.created.push(create);
      if (options.createError !== undefined) throw options.createError;
      return {
        id: "helper-id",
        start: async () => {
          calls.helperStarted += 1;
          if (options.startHelperError !== undefined) throw options.startHelperError;
        },
        remove: async () => {
          calls.removed.push(create.name ?? "");
        },
      };
    },
    listContainers: async (listOptions?: Docker.ContainerListOptions) => {
      if (listOptions !== undefined) calls.listFilters.push(listOptions);
      if (options.listError !== undefined) throw options.listError;
      return options.helpers ?? [];
    },
  };

  return { docker: docker as unknown as Docker, calls };
}

function checkerReturning(outcome: ReleaseCheckOutcome) {
  const latestRelease = vi.fn(async () => outcome);
  const checker: ReleaseChecker = { latestRelease };
  return { checker, latestRelease };
}

interface SetupOptions extends Partial<FakeDockerOptions> {
  updateDisabled?: boolean;
  controllerVersion?: string;
  outcome?: ReleaseCheckOutcome;
  hasActiveRuns?: UpdateServiceOptions["hasActiveRuns"];
  now?: () => number;
  idFactory?: () => string;
  hostname?: () => string;
  checker?: ReleaseChecker;
  store?: UpdateStore;
}

async function setup(options: SetupOptions = {}) {
  const directory = await mkdtemp(join(tmpdir(), "deployer-update-service-"));
  oldDirectories.push(directory);
  const dockerConfigDir = join(directory, "docker");
  await mkdir(dockerConfigDir, { recursive: true });
  const config: UpdateServiceConfig = {
    rootDir: directory,
    dockerSocket: "/var/run/docker.sock",
    dockerConfigPath: join(dockerConfigDir, "config.json"),
    controllerContainer: "deployer-controller",
    updateDisabled: options.updateDisabled ?? false,
    updateCheckIntervalMs: 300_000,
    updateHealthTimeoutMs: 120_000,
    controllerVersion: options.controllerVersion ?? "0.8.0",
  };
  const store = options.store ?? new UpdateStore(directory);
  const fakeDocker = createFakeDocker(options);
  const outcome = options.outcome ?? {
    latestVersion: "0.9.0",
    checkedAt: "2026-02-01T00:00:00.000Z",
    error: null,
  };
  const fakeChecker = checkerReturning(outcome);
  const checker = options.checker ?? fakeChecker.checker;
  const serviceOptions: UpdateServiceOptions = {
    docker: fakeDocker.docker,
    config,
    checker,
    store,
    ...(options.hasActiveRuns === undefined ? {} : { hasActiveRuns: options.hasActiveRuns }),
    hostname: options.hostname ?? (() => MANAGED_HOSTNAME),
    now: options.now ?? (() => Date.parse("2026-02-01T00:00:00.000Z")),
    idFactory: options.idFactory ?? (() => "update-id-1234"),
  };
  const service = createUpdateService(serviceOptions);
  return {
    directory,
    dockerConfigDir,
    config,
    store,
    service,
    calls: fakeDocker.calls,
    latestRelease: fakeChecker.latestRelease,
  };
}

describe("update service availability and status", () => {
  it("reports self-update disabled by env without inspecting Docker or the registry", async () => {
    const { service, calls, latestRelease } = await setup({ updateDisabled: true });
    const status = await service.status();

    expect(status).toMatchObject({
      currentVersion: "0.8.0",
      latestVersion: null,
      updateAvailable: false,
      enabled: false,
      state: "idle",
      disabledReason: expect.stringContaining("DEPLOYER_UPDATE_DISABLED"),
    });
    expect(calls.inspected).toEqual([]);
    expect(latestRelease).not.toHaveBeenCalled();
    await expect(service.start()).rejects.toBeInstanceOf(UpdateUnavailableError);
  });

  it("reports unavailable outside the managed container or without Docker", async () => {
    const missing = await setup({
      inspect: async () => {
        throw dockerError(404, "No such container");
      },
    });
    await expect(missing.service.status()).resolves.toMatchObject({
      enabled: false,
      disabledReason: expect.stringContaining("managed"),
    });
    await expect(missing.service.start()).rejects.toMatchObject({
      name: "UpdateUnavailableError",
    });

    const dockerDown = await setup({
      inspect: async () => {
        throw new Error("connect ENOENT /var/run/docker.sock");
      },
    });
    await expect(dockerDown.service.status()).resolves.toMatchObject({
      enabled: false,
      disabledReason: expect.stringContaining("Docker is unavailable"),
    });

    const unlabeled = await setup({
      inspect: async () => {
        const info = managedInspect();
        info.Config = { ...info.Config, Labels: {} };
        return info;
      },
    });
    await expect(unlabeled.service.status()).resolves.toMatchObject({
      enabled: false,
      disabledReason: expect.stringContaining("com.deployer.managed=true"),
    });

    const outside = await setup({ hostname: () => "localhost" });
    await expect(outside.service.status()).resolves.toMatchObject({
      enabled: false,
      disabledReason: expect.stringContaining("inside the managed"),
    });
  });

  it("reports the current version, cached latest release and update availability", async () => {
    const { service, latestRelease } = await setup();
    const status = await service.status();

    expect(status).toEqual({
      currentVersion: "0.8.0",
      latestVersion: "0.9.0",
      updateAvailable: true,
      enabled: true,
      disabledReason: null,
      state: "idle",
      fromVersion: null,
      toVersion: null,
      startedAt: null,
      finishedAt: null,
      error: null,
      rolledBack: null,
      checkedAt: "2026-02-01T00:00:00.000Z",
      checkError: null,
    });
    expect(latestRelease).toHaveBeenCalledTimes(1);
  });

  it("reports registry check failures while keeping status available", async () => {
    const { service } = await setup({
      outcome: {
        latestVersion: "0.9.0",
        checkedAt: "2026-02-01T00:00:00.000Z",
        error: "could not reach GitHub Container Registry: offline",
      },
    });
    await expect(service.status()).resolves.toMatchObject({
      enabled: true,
      latestVersion: "0.9.0",
      updateAvailable: true,
      checkedAt: "2026-02-01T00:00:00.000Z",
      checkError: "could not reach GitHub Container Registry: offline",
    });
  });

  it("reports a persisted update outcome after restart", async () => {
    const { service, store } = await setup({
      outcome: {
        latestVersion: "0.8.0",
        checkedAt: "2026-02-01T00:00:00.000Z",
        error: null,
      },
    });
    await store.begin({
      updateId: "old-update",
      fromVersion: "0.8.0",
      toVersion: "0.9.0",
      startedAt: "2026-01-01T00:00:00.000Z",
    });
    await store.finish("old-update", {
      status: "failed",
      finishedAt: "2026-01-01T00:01:00.000Z",
      error: "unhealthy",
      rolledBack: true,
    });

    await expect(service.status()).resolves.toMatchObject({
      currentVersion: "0.8.0",
      latestVersion: "0.8.0",
      updateAvailable: false,
      state: "failed",
      fromVersion: "0.8.0",
      toVersion: "0.9.0",
      error: "unhealthy",
      rolledBack: true,
      startedAt: "2026-01-01T00:00:00.000Z",
      finishedAt: "2026-01-01T00:01:00.000Z",
    });
  });
});

describe("starting self-update", () => {
  it("refuses while a deploy run is active or queued", async () => {
    const { service, store, calls, latestRelease } = await setup({
      hasActiveRuns: () => true,
    });
    await expect(service.start()).rejects.toBeInstanceOf(UpdateConflictError);
    await expect(service.start()).rejects.toThrow(/deploy run is running/);
    expect(calls.created).toEqual([]);
    expect(latestRelease).not.toHaveBeenCalled();
    await expect(store.read()).resolves.toMatchObject({ status: "idle" });
  });

  it("refuses while another update is already in progress", async () => {
    const { service, store, calls } = await setup();
    await store.begin({ updateId: "existing", fromVersion: "0.8.0", toVersion: "0.9.0" });

    await expect(service.start()).rejects.toMatchObject({
      name: "UpdateConflictError",
      message: "a controller update is already in progress",
    });
    expect(calls.created).toEqual([]);
  });

  it("refuses when the registry check fails, no release exists, or already up to date", async () => {
    const failedCheck = await setup({
      outcome: { latestVersion: null, checkedAt: null, error: "offline" },
    });
    await expect(failedCheck.service.start()).rejects.toMatchObject({
      name: "UpdateUnavailableError",
      message: expect.stringContaining("offline"),
    });
    await expect(failedCheck.store.read()).resolves.toMatchObject({ status: "idle" });

    const noRelease = await setup({
      outcome: { latestVersion: null, checkedAt: "2026-02-01T00:00:00.000Z", error: null },
    });
    await expect(noRelease.service.start()).rejects.toBeInstanceOf(UpdateUnavailableError);

    const current = await setup({
      outcome: { latestVersion: "0.8.0", checkedAt: "2026-02-01T00:00:00.000Z", error: null },
    });
    await expect(current.service.start()).rejects.toMatchObject({
      name: "UpdateConflictError",
      message: expect.stringContaining("already up to date"),
    });
  });

  it("persists updating and launches a detached helper using the current image", async () => {
    const { service, store, calls, latestRelease, directory, dockerConfigDir, config } =
      await setup();

    const status = await service.start();

    expect(latestRelease).toHaveBeenCalledWith({ force: true });
    expect(status).toMatchObject({
      currentVersion: "0.8.0",
      latestVersion: "0.9.0",
      updateAvailable: true,
      enabled: true,
      state: "updating",
      fromVersion: "0.8.0",
      toVersion: "0.9.0",
      startedAt: new Date(Date.parse("2026-02-01T00:00:00.000Z")).toISOString(),
      finishedAt: null,
      error: null,
      rolledBack: null,
    });
    await expect(store.read()).resolves.toMatchObject({
      status: "updating",
      updateId: "update-id-1234",
      fromVersion: "0.8.0",
      toVersion: "0.9.0",
    });

    expect(calls.helperStarted).toBe(1);
    expect(calls.created).toHaveLength(1);
    const create = calls.created[0]!;
    expect(create).toMatchObject({
      name: "deployer-update-update-id-1234",
      Image: "ghcr.io/etienne-dldc/deployer:0.8.0",
      Entrypoint: ["node"],
      Cmd: ["dist/main.mjs", "update-worker"],
      Labels: {
        "com.deployer.update": "true",
        "com.deployer.update.id": "update-id-1234",
      },
    });
    expect(create.Env).toEqual(
      expect.arrayContaining([
        `DEPLOYER_DATA_DIR=${directory}`,
        "DOCKER_SOCKET=/var/run/docker.sock",
        `DEPLOYER_DOCKER_CONFIG=${config.dockerConfigPath}`,
        "DEPLOYER_UPDATE_ID=update-id-1234",
        "DEPLOYER_UPDATE_TARGET_VERSION=0.9.0",
        "DEPLOYER_UPDATE_FROM_VERSION=0.8.0",
        "DEPLOYER_UPDATE_CONTAINER_NAME=deployer-controller",
        "DEPLOYER_UPDATE_HELPER_NAME=deployer-update-update-id-1234",
        "DEPLOYER_UPDATE_HEALTH_TIMEOUT_MS=120000",
      ]),
    );
    expect(create.HostConfig).toMatchObject({
      Binds: [
        "/data:/data",
        "/var/run/docker.sock:/var/run/docker.sock:rw",
        `${directory}:${directory}:rw`,
        `${dockerConfigDir}:${dockerConfigDir}:ro`,
      ],
      Mounts: [{ Type: "volume", Source: "cache", Target: "/cache" }],
      NetworkMode: "none",
      AutoRemove: true,
      RestartPolicy: { Name: "no" },
    });
  });

  it("marks the attempt failed when launching the helper fails", async () => {
    const { service, store, calls } = await setup({
      startHelperError: new Error("cannot start helper"),
    });

    await expect(service.start()).rejects.toBeInstanceOf(UpdateLaunchError);
    await expect(store.read()).resolves.toMatchObject({
      status: "failed",
      error: expect.stringContaining("cannot start helper"),
      rolledBack: false,
    });
    expect(calls.removed).toContain("deployer-update-update-id-1234");
  });

  it("blocks concurrent starts and exposes an in-progress reservation to deploy guards", async () => {
    let finishCheck: ((outcome: ReleaseCheckOutcome) => void) | undefined;
    const latestRelease = vi.fn(
      () =>
        new Promise<ReleaseCheckOutcome>((resolve) => {
          finishCheck = resolve;
        }),
    );
    const { service, store } = await setup({
      checker: { latestRelease },
    });

    const startPromise = service.start();
    await vi.waitFor(() => {
      expect(latestRelease).toHaveBeenCalledTimes(1);
    });
    expect(service.blocksDeploys()).toBe(true);
    await expect(service.start()).rejects.toBeInstanceOf(UpdateConflictError);

    finishCheck?.({
      latestVersion: "0.9.0",
      checkedAt: "2026-02-01T00:00:00.000Z",
      error: null,
    });
    await expect(startPromise).resolves.toMatchObject({ state: "updating" });
    expect(service.blocksDeploys()).toBe(false);
    expect((await store.read()).status).toBe("updating");
  });

  it("refuses an async active-run check after validation starts", async () => {
    const { service, calls, store } = await setup({
      hasActiveRuns: async () => true,
    });
    await expect(service.start()).rejects.toMatchObject({
      name: "UpdateConflictError",
      message: expect.stringContaining("deploy run is running"),
    });
    expect(calls.created).toEqual([]);
    expect((await store.read()).status).toBe("idle");
  });
});

describe("interrupted update recovery", () => {
  it("leaves updating alone while the helper container still exists", async () => {
    const { service, store, calls } = await setup({
      helpers: [{ Id: "helper", Names: ["/deployer-update-1"] } as Docker.ContainerInfo],
    });
    await store.begin({ updateId: "update-1", fromVersion: "0.8.0", toVersion: "0.9.0" });

    await expect(service.recoverInterruptedUpdate()).resolves.toMatchObject({
      status: "updating",
      updateId: "update-1",
    });
    expect(calls.listFilters).toEqual([
      {
        all: true,
        filters: { label: ["com.deployer.update.id=update-1"] },
      },
    ]);
  });

  it("marks a vanished helper failed with rollback when the old version is running", async () => {
    const { service, store } = await setup();
    await store.begin({ updateId: "update-1", fromVersion: "0.8.0", toVersion: "0.9.0" });

    await expect(service.recoverInterruptedUpdate()).resolves.toMatchObject({
      status: "failed",
      updateId: "update-1",
      rolledBack: true,
      error: expect.stringContaining("controller version is 0.8.0"),
    });
  });

  it("marks a vanished helper succeeded when the new version is already running", async () => {
    const { service, store } = await setup({ controllerVersion: "0.9.0" });
    await store.begin({ updateId: "update-1", fromVersion: "0.8.0", toVersion: "0.9.0" });

    await expect(service.recoverInterruptedUpdate()).resolves.toMatchObject({
      status: "succeeded",
      updateId: "update-1",
      rolledBack: false,
      error: null,
    });
  });

  it("reconciles a vanished helper when status is read on the still-running controller", async () => {
    const { service, store } = await setup();
    await store.begin({ updateId: "update-1", fromVersion: "0.8.0", toVersion: "0.9.0" });

    await expect(service.status()).resolves.toMatchObject({
      state: "failed",
      rolledBack: true,
      error: expect.stringContaining("controller version is 0.8.0"),
    });
  });

  it("leaves state untouched when Docker cannot be listed", async () => {
    const { service, store } = await setup({ listError: new Error("docker down") });
    await store.begin({ updateId: "update-1", fromVersion: "0.8.0", toVersion: "0.9.0" });

    await expect(service.recoverInterruptedUpdate()).resolves.toMatchObject({
      status: "updating",
    });
  });
});
