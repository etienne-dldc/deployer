import { resolve } from "node:path";
import type Docker from "dockerode";
import { createDockerAuthStore, type DockerAuthStore } from "../docker/auth.ts";
import { createDockerClient } from "../docker/client.ts";
import { pullImageWithAuth } from "../docker/images.ts";
import {
  ControllerReplacementError,
  replaceControllerContainer,
  type ReplaceControllerOptions,
} from "./replace.ts";
import type { UpdateStore } from "./store.ts";
import { UpdateStore as DefaultUpdateStore } from "./store.ts";
import { controllerImageForVersion, parseReleaseTag } from "./version.ts";

const DEFAULT_HEALTH_TIMEOUT_MS = 120_000;
const DEFAULT_HEALTH_POLL_MS = 1_000;

export interface UpdateWorkerConfig {
  rootDir: string;
  dockerSocket: string;
  dockerConfigPath: string;
  updateId: string;
  targetVersion: string;
  fromVersion: string | null;
  containerName: string;
  helperName: string;
  healthTimeoutMs: number;
  healthPollMs: number;
}

export interface UpdateWorkerResult {
  ok: boolean;
  error: string | null;
  rolledBack: boolean;
}

export interface RunUpdateWorkerOptions {
  env?: NodeJS.ProcessEnv;
  docker?: Docker;
  dockerAuth?: DockerAuthStore;
  store?: UpdateStore;
  replace?: (options: ReplaceControllerOptions) => Promise<void>;
  now?: () => number;
}

export function loadUpdateWorkerConfig(env: NodeJS.ProcessEnv = process.env): UpdateWorkerConfig {
  const updateId = requiredEnv(env, "DEPLOYER_UPDATE_ID");
  const targetVersion = requiredEnv(env, "DEPLOYER_UPDATE_TARGET_VERSION");
  if (parseReleaseTag(targetVersion) === null) {
    throw new Error(`invalid target version ${JSON.stringify(targetVersion)}`);
  }
  const fromVersion = env.DEPLOYER_UPDATE_FROM_VERSION?.trim() || null;
  const rootDir = resolve(env.DEPLOYER_DATA_DIR?.trim() || ".deployer");
  const dockerSocket = env.DOCKER_SOCKET?.trim() || "/var/run/docker.sock";
  const dockerConfigPath = env.DEPLOYER_DOCKER_CONFIG?.trim() || "/root/.docker/config.json";
  const containerName = env.DEPLOYER_UPDATE_CONTAINER_NAME?.trim() || "deployer-controller";
  const helperName = env.DEPLOYER_UPDATE_HELPER_NAME?.trim() || `deployer-update-${updateId}`;

  return {
    rootDir,
    dockerSocket,
    dockerConfigPath,
    updateId,
    targetVersion,
    fromVersion,
    containerName,
    helperName,
    healthTimeoutMs: parsePositive(
      env.DEPLOYER_UPDATE_HEALTH_TIMEOUT_MS,
      DEFAULT_HEALTH_TIMEOUT_MS,
      "DEPLOYER_UPDATE_HEALTH_TIMEOUT_MS",
    ),
    healthPollMs: parsePositive(
      env.DEPLOYER_UPDATE_HEALTH_POLL_MS,
      DEFAULT_HEALTH_POLL_MS,
      "DEPLOYER_UPDATE_HEALTH_POLL_MS",
    ),
  };
}

/**
 * Entry point for the detached helper container (`main.mjs update-worker`).
 *
 * Runs in a separate container using the current controller image, so it
 * survives the controller being stopped/replaced. Pull runs before stopping
 * the old controller, and the terminal state is always written to the shared
 * data directory before the helper exits.
 */
export async function runUpdateWorker(
  options: RunUpdateWorkerOptions = {},
): Promise<UpdateWorkerResult> {
  const config = loadUpdateWorkerConfig(options.env ?? process.env);
  const store = options.store ?? new DefaultUpdateStore(config.rootDir);
  const docker = options.docker ?? createDockerClient(config.dockerSocket);
  const dockerAuth = options.dockerAuth ?? createDockerAuthStore(config.dockerConfigPath);
  const replace = options.replace ?? replaceControllerContainer;
  const now = options.now ?? Date.now;

  try {
    const targetImage = controllerImageForVersion(config.targetVersion);
    await pullImageWithAuth(docker, targetImage, dockerAuth.authForImage(targetImage));
    await replace({
      docker,
      containerName: config.containerName,
      targetImage,
      previousContainerName: `${config.containerName}-previous-${config.updateId.slice(0, 8)}`,
      healthTimeoutMs: config.healthTimeoutMs,
      healthPollMs: config.healthPollMs,
    });
    await store.finish(config.updateId, {
      status: "succeeded",
      finishedAt: new Date(now()).toISOString(),
      error: null,
      rolledBack: false,
    });
    return { ok: true, error: null, rolledBack: false };
  } catch (error) {
    const rolledBack = error instanceof ControllerReplacementError ? error.rolledBack : false;
    const message = errorMessage(error);
    await store
      .finish(config.updateId, {
        status: "failed",
        finishedAt: new Date(now()).toISOString(),
        error: message,
        rolledBack,
      })
      .catch((storeError: unknown) => {
        console.error("could not persist update failure state", storeError);
      });
    console.error(`controller update failed: ${message}`);
    return { ok: false, error: message, rolledBack };
  } finally {
    // AutoRemove also cleans the helper on exit; an explicit best-effort
    // removal covers daemons or tests that inspect the helper container.
    await docker
      .getContainer(config.helperName)
      .remove({ force: true })
      .catch(() => undefined);
  }
}

function requiredEnv(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (value === undefined || value === "") {
    throw new Error(`${name} is required for the update helper`);
  }
  return value;
}

function parsePositive(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`Invalid ${name}=${JSON.stringify(raw)}`);
  }
  return value;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return String(error);
}
