import { join, resolve } from "node:path";
import { DEFAULT_SCHEDULER_POLL_INTERVAL_MS } from "./schedule/scheduler.ts";

export interface Config {
  port: number;
  host: string;
  publicToken: string;
  /**
   * Controller root holding `repo/` (the deploy git repository) and `run/`
   * (socket, scratch space). It must be a host path mounted at the same
   * location in the controller and in deploy run containers, so the bind mounts
   * the controller passes to Swarm resolve on the host.
   */
  rootDir: string;
  /** Path of the internal Unix socket used by deploy-code runs. */
  socketPath: string;
  /** Docker socket the controller connects to. */
  dockerSocket: string;
  /**
   * Docker CLI config JSON whose `auths` registry credentials are forwarded to
   * Swarm service create/update and image pulls.
   */
  dockerConfigPath: string;
  /**
   * Image that runs deploy packages. It only needs Node and the harness; the
   * artifact is mounted read-only, so no per-deploy image is built.
   */
  runnerImage: string;
  /** Wall-clock cap for one deploy run. */
  runTimeoutMs: number;
  /** Polling cadence for due `ctx.schedule.setNextRun` declarations. */
  schedulePollIntervalMs: number;
  /** Controller-wide wall-clock cap for one `ctx.job.run` container. */
  jobTimeoutMs: number;
}

const DEFAULT_PORT = 8787;
const DEFAULT_HOST = "0.0.0.0";
const DEFAULT_ROOT_DIR = ".deployer";
const DEFAULT_DOCKER_SOCKET = "/var/run/docker.sock";
const DEFAULT_DOCKER_CONFIG = "/root/.docker/config.json";
const DEFAULT_RUNNER_IMAGE = "deployer-runner-base:dev";
const DEFAULT_RUN_TIMEOUT_MS = 600_000;
const DEFAULT_JOB_TIMEOUT_MS = 600_000;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const publicToken = env.DEPLOYER_TOKEN;
  if (!publicToken || publicToken.trim() === "") {
    throw new Error("DEPLOYER_TOKEN is required; refusing to start without it");
  }

  const rootDir = absolutePath(env.DEPLOYER_DATA_DIR, DEFAULT_ROOT_DIR);

  return {
    port: parsePort(env.PORT),
    host: env.HOST?.trim() || DEFAULT_HOST,
    publicToken,
    rootDir,
    socketPath: absolutePath(env.DEPLOYER_SOCKET_PATH, join(rootDir, "run", "deployer.sock")),
    dockerSocket: env.DOCKER_SOCKET?.trim() || DEFAULT_DOCKER_SOCKET,
    dockerConfigPath: env.DEPLOYER_DOCKER_CONFIG?.trim() || DEFAULT_DOCKER_CONFIG,
    runnerImage: env.DEPLOYER_RUNNER_IMAGE?.trim() || DEFAULT_RUNNER_IMAGE,
    runTimeoutMs: parsePositive(
      env.DEPLOYER_RUN_TIMEOUT_MS,
      DEFAULT_RUN_TIMEOUT_MS,
      "DEPLOYER_RUN_TIMEOUT_MS",
    ),
    schedulePollIntervalMs: parsePositive(
      env.DEPLOYER_SCHEDULE_POLL_INTERVAL_MS,
      DEFAULT_SCHEDULER_POLL_INTERVAL_MS,
      "DEPLOYER_SCHEDULE_POLL_INTERVAL_MS",
    ),
    jobTimeoutMs: parsePositive(
      env.DEPLOYER_JOB_TIMEOUT_MS,
      DEFAULT_JOB_TIMEOUT_MS,
      "DEPLOYER_JOB_TIMEOUT_MS",
    ),
  };
}

function parsePositive(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }

  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`Invalid ${name}=${JSON.stringify(raw)}`);
  }

  return value;
}

function absolutePath(raw: string | undefined, fallback: string): string {
  const value = raw?.trim();
  return resolve(value === undefined || value === "" ? fallback : value);
}

function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") {
    return DEFAULT_PORT;
  }

  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`Invalid PORT=${JSON.stringify(raw)}`);
  }

  return port;
}
