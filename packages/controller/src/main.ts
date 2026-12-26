import { rm } from "node:fs/promises";
import { join } from "node:path";
import { BackupStore } from "./backup/store.ts";
import { loadConfig } from "./config.ts";
import { createDockerAuthStore } from "./docker/auth.ts";
import { createDockerClient } from "./docker/client.ts";
import { createImageManager } from "./docker/images.ts";
import { createJobManager } from "./docker/jobs.ts";
import { createNetworkManager } from "./docker/networks.ts";
import { createServiceManager } from "./docker/services.ts";
import { createDeployerEngine } from "./internal/engine.ts";
import { createInternalServer } from "./internal/server.ts";
import { RunTokenStore } from "./internal/tokens.ts";
import { createMaintenanceRunner } from "./maintenance.ts";
import { createApplyService } from "./pipeline/apply.ts";
import { DeployRepository } from "./pipeline/repo.ts";
import { removeOrphanRuns } from "./pipeline/run.ts";
import { DeployRunStore } from "./pipeline/runs.ts";
import { createScheduleScheduler } from "./schedule/scheduler.ts";
import { ScheduleStore } from "./schedule/store.ts";
import { SecretsStore } from "./secrets/store.ts";
import { ObsoleteStore } from "./service/obsolete.ts";
import { StateStore } from "./state/store.ts";
import { createStorageService } from "./storage/service.ts";
import { createPublicGraphEngine } from "./public-graph.ts";
import { createServer } from "./server.ts";
import { runUpdateBootstrap } from "./update/bootstrap.ts";
import { UpdateConflictError } from "./update/errors.ts";
import { createUpdateService } from "./update/service.ts";
import { runUpdateWorker } from "./update/worker.ts";

if (process.argv[2] === "update-worker") {
  try {
    const result = await runUpdateWorker();
    if (!result.ok) process.exitCode = 1;
  } catch (error) {
    console.error("controller update helper failed", error);
    process.exitCode = 1;
  }
} else if (process.argv[2] === "update-bootstrap") {
  try {
    const result = await runUpdateBootstrap();
    if (!result.ok) process.exitCode = 1;
  } catch (error) {
    console.error("controller update bootstrap failed", error);
    process.exitCode = 1;
  }
} else {
  await runController();
}

async function runController(): Promise<void> {
  const config = loadConfig();

  const docker = createDockerClient(config.dockerSocket);
  const dockerAuth = createDockerAuthStore(config.dockerConfigPath);
  const loggingDefaults = {
    maxSizeBytes: config.logMaxSizeBytes,
    maxFiles: config.logMaxFiles,
  };
  const services = createServiceManager(docker, config.rootDir, {
    runnerImage: config.runnerImage,
    dockerAuth,
    loggingDefaults,
  });
  const networks = createNetworkManager(docker);
  const images = createImageManager(docker, {
    dockerAuth,
    runnerImage: config.runnerImage,
    controllerContainer: config.controllerContainer,
  });
  const jobs = createJobManager(docker, {
    runnerImage: config.runnerImage,
    dockerAuth,
    maxTimeoutMs: config.jobTimeoutMs,
    loggingDefaults,
  });
  const secrets = new SecretsStore(join(config.rootDir, "secrets"));
  const obsolete = new ObsoleteStore(config.rootDir);
  const backups = new BackupStore(config.rootDir);
  const schedule = new ScheduleStore(config.rootDir);
  const state = new StateStore(config.rootDir);
  const storage = createStorageService(docker, {
    rootDir: config.rootDir,
    storageRoots: config.storageRoots,
    runnerImage: config.runnerImage,
    loggingDefaults,
    defaults: {
      logMaxSizeBytes: config.logMaxSizeBytes,
      logMaxFiles: config.logMaxFiles,
      runRetentionCount: config.runRetentionCount,
      runRetentionDays: config.runRetentionDays,
      repoHistoryCount: config.repoHistoryCount,
      imagePruneAgeDays: config.imagePruneAgeDays,
    },
  });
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
  const tokens = new RunTokenStore();
  const repository = new DeployRepository(join(config.rootDir, "repo"));
  const runs = new DeployRunStore(config.rootDir);
  let updateGuard: () => Promise<void> = async () => {};
  const apply = createApplyService({
    docker,
    rootDir: config.rootDir,
    repository,
    tokens,
    socketPath: config.socketPath,
    runnerImage: config.runnerImage,
    runTimeoutMs: config.runTimeoutMs,
    obsolete,
    runs,
    schedule,
    guard: () => updateGuard(),
    loggingDefaults,
  });
  const updates = createUpdateService({
    docker,
    dockerAuth,
    config: {
      rootDir: config.rootDir,
      dockerSocket: config.dockerSocket,
      dockerConfigPath: config.dockerConfigPath,
      controllerContainer: config.controllerContainer,
      updateDisabled: config.updateDisabled,
      updateCheckIntervalMs: config.updateCheckIntervalMs,
      updateHealthTimeoutMs: config.updateHealthTimeoutMs,
      controllerVersion: config.controllerVersion,
    },
    hasActiveRuns: () => apply.hasPendingOperations() || runs.hasActive(),
  });
  updateGuard = async () => {
    if (updates.blocksDeploys() || (await updates.isUpdateInProgress())) {
      throw new UpdateConflictError(
        "cannot deploy while a controller update is in progress; wait for it to finish",
      );
    }
  };
  const { engine: publicGraphEngine } = createPublicGraphEngine(
    services,
    secrets,
    obsolete,
    () => apply.redeploy(),
    runs,
    backups,
    schedule,
    () => apply.startRedeploy(),
    updates,
    storage,
    config.environment,
  );
  const scheduler = createScheduleScheduler({
    schedule,
    redeploy: () => apply.redeploy(),
    pollIntervalMs: config.schedulePollIntervalMs,
  });

  const internal = await createInternalServer({
    socketPath: config.socketPath,
    tokens,
    engine,
  });

  const orphans = await removeOrphanRuns(docker).catch((error: unknown) => {
    console.error("could not clean up orphan run containers", error);
    return 0;
  });
  const recoveredRuns = await runs.recoverInterrupted().catch((error: unknown) => {
    console.error("could not recover interrupted deploy runs", error);
    return 0;
  });
  const recoveredUpdate = await updates.recoverInterruptedUpdate().catch((error: unknown) => {
    console.error("could not recover interrupted controller update", error);
    return null;
  });
  const maintenance = createMaintenanceRunner({
    runs,
    repository,
    images,
    runRetentionCount: config.runRetentionCount,
    runRetentionDays: config.runRetentionDays,
    repoHistoryCount: config.repoHistoryCount,
    imagePruneAgeDays: config.imagePruneAgeDays,
    intervalMs: config.maintenanceIntervalMs,
    isBusy: async () =>
      apply.hasPendingOperations() ||
      runs.hasActive() ||
      updates.blocksDeploys() ||
      (await updates.isUpdateInProgress()),
  });
  maintenance.start();

  const server = createServer(
    config,
    (request) => apply.apply(request),
    secrets,
    services,
    obsolete,
    (request) => apply.redeploy(request),
    publicGraphEngine,
    backups,
    schedule,
    updates,
    storage,
  );

  server.listen(config.port, config.host, () => {
    console.log(`deployer controller listening on http://${config.host}:${config.port}`);
    console.log(`deployer internal socket at ${config.socketPath}`);
    console.log(
      `deploy repository at ${repository.directory}${orphans > 0 ? ` (removed ${String(orphans)} orphan runs)` : ""}`,
    );
    console.log(
      `deploy runs at ${runs.directory}${recoveredRuns > 0 ? ` (marked ${String(recoveredRuns)} interrupted runs failed)` : ""}`,
    );
    if (recoveredUpdate !== null && recoveredUpdate.status !== "idle") {
      console.log(`controller update state: ${recoveredUpdate.status}`);
    }
    console.log(`schedule scheduler polling every ${String(config.schedulePollIntervalMs)}ms`);
    scheduler.start();
  });

  let shuttingDown = false;

  function shutdown(signal: string): void {
    if (shuttingDown) return;
    shuttingDown = true;

    console.log(`received ${signal}, shutting down`);

    const forceExit = setTimeout(() => {
      console.error("shutdown timed out");
      process.exit(1);
    }, 10_000);
    forceExit.unref();

    void closeAll()
      .then(() => {
        clearTimeout(forceExit);
        process.exit(0);
      })
      .catch((error: unknown) => {
        clearTimeout(forceExit);
        console.error(error);
        process.exit(1);
      });
  }

  async function closeAll(): Promise<void> {
    await Promise.all([maintenance.stop(), scheduler.stop()]);
    await Promise.all([closeHttp(), closeInternal()]);
  }

  function closeHttp(): Promise<void> {
    return new Promise((resolve, reject) => {
      // Existing connections (an apply in progress) are allowed to finish; the
      // force-exit timer above bounds how long that can take.
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }

  function closeInternal(): Promise<void> {
    const closed = new Promise<void>((resolve) => {
      if (!internal.listening) {
        resolve();
        return;
      }
      internal.close(() => resolve());
    });

    return closed.then(() => rm(config.socketPath, { force: true }));
  }

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}
