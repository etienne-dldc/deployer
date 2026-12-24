import type Docker from "dockerode";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describePackage, extractDeployPackage, readDeployPackage } from "@dldc/deployer-artifact";
import type { LogLevel } from "@dldc/deployer-sdk";
import type { RunTokenStore } from "../internal/tokens.ts";
import type { LoggingDefaults } from "../service/logging.ts";
import { ObsoleteStore } from "../service/obsolete.ts";
import { DeployRepository } from "./repo.ts";
import { DEFAULT_RUN_TIMEOUT_MS, runDeployContainer } from "./run.ts";
import { DeployRunStore } from "./runs.ts";
import { ScheduleStore } from "../schedule/store.ts";
import type { ScheduledRun } from "@dldc/deployer-api";

export interface ApplyRequest {
  /** Gzipped npm package tarball. */
  tar: Uint8Array;
  message?: string;
}

export interface RedeployRequest {
  message?: string;
}

export type ApplyStatus = "success" | "failed";

export interface ApplyResult {
  runId: string;
  commit: string | null;
  status: ApplyStatus;
  logs: string;
}

/** Raised when a redeploy is requested on a controller with no deploy history. */
export class NoDeployHistoryError extends Error {
  constructor() {
    super("no deploy history to redeploy");
    this.name = "NoDeployHistoryError";
  }
}

export interface RedeployStartResult {
  runId: string;
}

export interface ApplyService {
  apply(request: ApplyRequest): Promise<ApplyResult>;
  redeploy(request?: RedeployRequest): Promise<ApplyResult>;
  /** Start a redeploy and resolve once its persisted run exists. */
  startRedeploy(request?: RedeployRequest): Promise<RedeployStartResult>;
  /** True while any apply/redeploy is queued, starting or running. */
  hasPendingOperations(): boolean;
}

export interface ApplyServiceOptions {
  docker: Docker;
  rootDir: string;
  repository: DeployRepository;
  tokens: RunTokenStore;
  socketPath: string;
  /** Image that runs deploy packages. */
  runnerImage: string;
  runTimeoutMs?: number;
  /** Shared obsolete set store; defaults to one rooted at `rootDir`. */
  obsolete?: ObsoleteStore;
  /** Shared deploy run history store; defaults to one rooted at `rootDir`. */
  runs?: DeployRunStore;
  /** Shared next-run schedule store; defaults to one rooted at `rootDir`. */
  schedule?: ScheduleStore;
  /** Optional safety check run before starting an apply/redeploy (for self-update gating). */
  guard?: () => Promise<void>;
  /** Effective controller default log rotation for deploy run containers. */
  loggingDefaults?: LoggingDefaults;
}

/**
 * The apply pipeline: package -> validate -> git commit -> isolated run.
 *
 * The package is validated before anything is committed, so an invalid
 * artifact is a 400 and never enters the history. Dependencies are resolved in
 * CI: the runner mounts the unpacked package and imports its entry, it never
 * installs anything.
 *
 * Runs are serialized: the deploy repository and the socket are single-tenant,
 * and two overlapping applies would race on the same history.
 *
 * A failure keeps the commit and any changes the run already applied; the run
 * log is the record, and re-running the same package is safe because deploy
 * code reconciles against live state.
 */
export function createApplyService(options: ApplyServiceOptions): ApplyService {
  const queue = new SerialQueue();
  const workRoot = join(options.rootDir, "run", "work");
  const obsolete = options.obsolete ?? new ObsoleteStore(options.rootDir);
  const runs = options.runs ?? new DeployRunStore(options.rootDir);
  const schedule = options.schedule ?? new ScheduleStore(options.rootDir);
  let pendingOperations = 0;

  function enqueue<T>(task: () => Promise<T>): Promise<T> {
    pendingOperations += 1;
    return queue.run(task).finally(() => {
      pendingOperations -= 1;
    });
  }

  return {
    apply(request) {
      return enqueue(() => applyOnce(request));
    },
    redeploy(request = {}) {
      return enqueue(() => redeployOnce(request));
    },
    startRedeploy(request = {}) {
      pendingOperations += 1;
      return new Promise<RedeployStartResult>((resolve, reject) => {
        let started = false;
        const task = queue.run(() =>
          redeployOnce(request, (runId) => {
            started = true;
            resolve({ runId });
          }),
        );
        void task
          .catch((error: unknown) => {
            if (started) {
              console.error("redeploy failed after it started", error);
            } else {
              reject(error);
            }
          })
          .finally(() => {
            pendingOperations -= 1;
          });
      });
    },
    hasPendingOperations() {
      return pendingOperations > 0;
    },
  };

  async function commitRunSchedule(
    runId: string,
    log: (level: LogLevel, message: string) => void,
  ): Promise<ScheduledRun | null> {
    let committed: ScheduledRun | null | undefined;
    try {
      committed = await schedule.commitPending(runId);
    } catch (error) {
      log("error", `failed to commit next scheduled run: ${errorMessage(error)}`);
      throw error;
    }
    if (committed === undefined) return null;
    if (committed === null) {
      log("info", "next scheduled run cleared");
      return null;
    }
    log("info", `next run scheduled for ${committed.at}`);
    return committed;
  }

  async function beginRun(kind: "apply" | "redeploy", runId: string) {
    const logs: string[] = [];
    const writer = await runs.start({ runId, kind });
    const append = (text: string) => {
      logs.push(text);
      writer.append(text);
    };
    const log = (level: LogLevel, message: string) => {
      append(`[${level}] ${message}\n`);
    };
    return { logs, append, log, writer };
  }

  async function applyOnce(request: ApplyRequest): Promise<ApplyResult> {
    await options.guard?.();
    // InvalidPackageError propagates to the HTTP layer as a 400.
    const pkg = readDeployPackage(request.tar);

    const runId = randomUUID();
    const { logs, append, log, writer } = await beginRun("apply", runId);
    const workDir = join(workRoot, runId);
    const packageDir = join(workDir, "deploy");
    let commit: string | null = null;

    try {
      let status: ApplyStatus = "failed";
      let nextRun: ScheduledRun | null = null;
      try {
        log("info", `apply started (${runId})`);
        log("info", `package ${describePackage(pkg)}`);

        commit = await options.repository.commitWorktree(
          (directory) => extractDeployPackage(pkg, directory),
          commitMessage(
            request.message,
            `${pkg.manifest.name}@${pkg.manifest.version} (${runId.slice(0, 8)})`,
          ),
        );
        await writer.setCommit(commit);
        log("info", `committed ${commit}`);

        await extractDeployPackage(pkg, packageDir);
        await runPackage({
          runId,
          commit,
          packageDir,
          workDir,
          append,
          log,
          kind: "apply",
        });
        status = "success";
      } catch (error) {
        log("error", errorMessage(error));
      }

      try {
        // A next-run declaration is part of the completed run, even when the
        // run failed or timed out. Runs that never declared one leave the
        // persisted schedule untouched.
        nextRun = await commitRunSchedule(runId, log);
      } catch {
        status = "failed";
      }

      await writer.finish({ status, commit, nextRun });
      return { runId, commit, status, logs: logs.join("") };
    } finally {
      obsolete.discardPending(runId);
      schedule.discardPending(runId);
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async function redeployOnce(
    request: RedeployRequest,
    onStarted?: (runId: string) => void,
  ): Promise<ApplyResult> {
    await options.guard?.();
    const source = await options.repository.headCommit();
    if (source === null) {
      throw new NoDeployHistoryError();
    }

    const runId = randomUUID();
    const { logs, append, log, writer } = await beginRun("redeploy", runId);
    onStarted?.(runId);
    const workDir = join(workRoot, runId);
    const packageDir = join(workDir, "deploy");
    let commit: string | null = null;

    try {
      let status: ApplyStatus = "failed";
      let nextRun: ScheduledRun | null = null;
      try {
        log("info", `redeploy started (${runId})`);
        log("info", `source ${source}`);

        commit = await options.repository.commitEmpty(
          commitMessage(
            request.message,
            await storedPackageFallback(options.repository, source, runId),
          ),
        );
        await writer.setCommit(commit);
        log("info", `committed ${commit}`);

        await options.repository.extract(commit, packageDir);
        await runPackage({
          runId,
          commit,
          packageDir,
          workDir,
          append,
          log,
          kind: "redeploy",
        });
        status = "success";
      } catch (error) {
        log("error", errorMessage(error));
      }

      try {
        nextRun = await commitRunSchedule(runId, log);
      } catch {
        status = "failed";
      }

      await writer.finish({ status, commit, nextRun });
      return { runId, commit, status, logs: logs.join("") };
    } finally {
      obsolete.discardPending(runId);
      schedule.discardPending(runId);
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async function runPackage(input: {
    runId: string;
    commit: string;
    packageDir: string;
    workDir: string;
    append: (text: string) => void;
    log: (level: LogLevel, message: string) => void;
    kind: "apply" | "redeploy";
  }): Promise<void> {
    const { runId, commit, packageDir, workDir, append, log, kind } = input;
    const token = options.tokens.mint({ id: runId, commit, log });
    try {
      const result = await runDeployContainer(options.docker, {
        image: options.runnerImage,
        runId,
        token,
        packageDir,
        workDir,
        socketDir: dirname(options.socketPath),
        timeoutMs: options.runTimeoutMs ?? DEFAULT_RUN_TIMEOUT_MS,
        onOutput: append,
        ...(options.loggingDefaults === undefined
          ? {}
          : { loggingDefaults: options.loggingDefaults }),
      });

      if (result.timedOut) {
        throw new Error(
          `deploy run timed out after ${String(options.runTimeoutMs ?? DEFAULT_RUN_TIMEOUT_MS)}ms`,
        );
      }
      if (result.exitCode !== 0) {
        throw new Error(`deploy run exited with code ${String(result.exitCode)}`);
      }
    } finally {
      options.tokens.revoke(token);
    }

    await obsolete.commitPending(runId);

    log("info", `${kind} succeeded`);
  }
}

async function storedPackageFallback(
  repository: DeployRepository,
  commit: string,
  runId: string,
): Promise<string> {
  const raw = await repository.show(commit, "package.json");
  if (raw !== null) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (isPlainObject(parsed)) {
        const { name, version } = parsed;
        if (
          typeof name === "string" &&
          name !== "" &&
          typeof version === "string" &&
          version !== ""
        ) {
          return `${name}@${version} (${runId.slice(0, 8)})`;
        }
      }
    } catch {
      // Fall through to the commit-based message.
    }
  }

  return `redeploy ${commit.slice(0, 7)}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function commitMessage(raw: string | undefined, fallback: string): string {
  const text = raw
    ?.replace(/[\r\n\t]+/g, " ")
    .trim()
    .slice(0, 200);
  return text === undefined || text === "" ? fallback : text;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

class SerialQueue {
  #tail: Promise<unknown> = Promise.resolve();

  run<T>(task: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(task, task);
    this.#tail = result.catch(() => undefined);
    return result;
  }
}
