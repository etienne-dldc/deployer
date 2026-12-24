import type Docker from "dockerode";
import { createDockerAuthStore, type DockerAuthStore } from "../docker/auth.ts";
import { createDockerClient } from "../docker/client.ts";
import { UPDATE_ID_LABEL, UPDATE_LABEL } from "../docker/container-labels.ts";
import { pullImageWithAuth } from "../docker/images.ts";
import { errorMessage, isDockerNotFound, removeContainerIfPresent } from "./cleanup.ts";
import { buildHelperHostConfig } from "./helper-host-config.ts";
import type { UpdateStore } from "./store.ts";
import { UpdateStore as DefaultUpdateStore } from "./store.ts";
import { controllerImageForVersion } from "./version.ts";
import { loadUpdateWorkerConfig, type UpdateWorkerConfig } from "./worker.ts";

export interface UpdateBootstrapResult {
  ok: boolean;
  error: string | null;
  warning: string | null;
  targetContainerId: string | null;
}

export interface RunUpdateBootstrapOptions {
  env?: NodeJS.ProcessEnv;
  docker?: Docker;
  dockerAuth?: DockerAuthStore;
  store?: UpdateStore;
  now?: () => number;
}

/**
 * First-stage detached helper (`main.mjs update-bootstrap`).
 *
 * Runs from the current controller image so it only has to pull the validated
 * target image and launch that image's own `update-worker` with the preserved
 * update environment contract. The replacement logic therefore always belongs
 * to the version being installed. This stage never writes `succeeded`; only the
 * target worker does after it has replaced and verified the controller.
 */
export async function runUpdateBootstrap(
  options: RunUpdateBootstrapOptions = {},
): Promise<UpdateBootstrapResult> {
  const config = loadUpdateWorkerConfig(options.env ?? process.env);
  const store = options.store ?? new DefaultUpdateStore(config.rootDir);
  const docker = options.docker ?? createDockerClient(config.dockerSocket);
  const dockerAuth = options.dockerAuth ?? createDockerAuthStore(config.dockerConfigPath);
  const now = options.now ?? Date.now;

  let outcome: UpdateBootstrapResult = {
    ok: false,
    error: null,
    warning: null,
    targetContainerId: null,
  };
  let selfId: string | undefined;
  let targetContainerId: string | undefined;

  try {
    const selfInfo = await docker.getContainer(config.helperName).inspect();
    selfId =
      typeof selfInfo.Id === "string" && selfInfo.Id.trim() !== ""
        ? selfInfo.Id
        : config.helperName;

    const targetImage = controllerImageForVersion(config.targetVersion);
    let phase: "pull" | "launch" = "pull";
    try {
      await pullImageWithAuth(docker, targetImage, dockerAuth.authForImage(targetImage));
      phase = "launch";

      const targetHelperName = `${config.helperName}-target`;
      const targetEnv = buildTargetWorkerEnv(config, targetHelperName);
      const created = await docker.createContainer({
        name: targetHelperName,
        Image: targetImage,
        Entrypoint: ["node"],
        Cmd: ["dist/main.mjs", "update-worker"],
        Env: targetEnv,
        Labels: {
          [UPDATE_LABEL]: "true",
          [UPDATE_ID_LABEL]: config.updateId,
        },
        Tty: false,
        HostConfig: buildHelperHostConfig(selfInfo.HostConfig ?? {}, config),
      });
      const createdId = typeof created.id === "string" ? created.id.trim() : "";
      if (createdId === "") {
        throw new Error("Docker did not return an ID for the target update helper");
      }
      targetContainerId = createdId;
      await docker.getContainer(createdId).start();

      outcome = {
        ok: true,
        error: null,
        warning: null,
        targetContainerId: createdId,
      };
    } catch (error) {
      const detail = errorMessage(error);
      let message =
        phase === "launch" ? `could not launch target update helper: ${detail}` : detail;
      if (targetContainerId !== undefined) {
        const cleanup = await removeContainerIfPresent(docker, targetContainerId, {
          ignoreConflict: true,
        });
        if (cleanup.error !== null) {
          message = `${message}; could not remove target update helper ${targetContainerId}: ${cleanup.error}`;
        }
      }
      await store
        .finish(config.updateId, {
          status: "failed",
          finishedAt: new Date(now()).toISOString(),
          error: message,
          rolledBack: false,
        })
        .catch((storeError: unknown) => {
          console.error("could not persist update failure state", storeError);
        });
      console.error(`controller update bootstrap failed: ${message}`);
      outcome = {
        ok: false,
        error: message,
        warning: null,
        targetContainerId: targetContainerId ?? null,
      };
    }
  } catch (error) {
    const message = errorMessage(error);
    await store
      .finish(config.updateId, {
        status: "failed",
        finishedAt: new Date(now()).toISOString(),
        error: message,
        rolledBack: false,
      })
      .catch((storeError: unknown) => {
        console.error("could not persist update failure state", storeError);
      });
    console.error(`controller update bootstrap failed: ${message}`);
    outcome = { ok: false, error: message, warning: null, targetContainerId: null };
  }

  const cleanup = await cleanupHelperContainer(docker, selfId ?? config.helperName);
  if (cleanup !== null) {
    console.error(cleanup);
    outcome = {
      ...outcome,
      warning: outcome.warning === null ? cleanup : `${outcome.warning}; ${cleanup}`,
    };
  }
  return outcome;
}

function buildTargetWorkerEnv(config: UpdateWorkerConfig, targetHelperName: string): string[] {
  const env = [
    `DEPLOYER_DATA_DIR=${config.rootDir}`,
    `DOCKER_SOCKET=${config.dockerSocket}`,
    `DEPLOYER_DOCKER_CONFIG=${config.dockerConfigPath}`,
    `DEPLOYER_UPDATE_ID=${config.updateId}`,
    `DEPLOYER_UPDATE_TARGET_VERSION=${config.targetVersion}`,
    `DEPLOYER_UPDATE_CONTAINER_NAME=${config.containerName}`,
    `DEPLOYER_UPDATE_HELPER_NAME=${targetHelperName}`,
    `DEPLOYER_UPDATE_HEALTH_TIMEOUT_MS=${String(config.healthTimeoutMs)}`,
    `DEPLOYER_UPDATE_HEALTH_POLL_MS=${String(config.healthPollMs)}`,
  ];
  if (config.fromVersion !== null) {
    env.splice(5, 0, `DEPLOYER_UPDATE_FROM_VERSION=${config.fromVersion}`);
  }
  return env;
}

async function cleanupHelperContainer(
  docker: Docker,
  containerRef: string,
): Promise<string | null> {
  let ref = containerRef;
  try {
    const info = await docker.getContainer(containerRef).inspect();
    if (typeof info.Id === "string" && info.Id.trim() !== "") ref = info.Id;
  } catch (error) {
    if (isDockerNotFound(error)) return null;
  }
  const removal = await removeContainerIfPresent(docker, ref, { ignoreConflict: true });
  if (removal.error === null) return null;
  return `could not remove update bootstrap helper ${containerRef}: ${removal.error}`;
}
