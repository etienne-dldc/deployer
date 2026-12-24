import type Docker from "dockerode";
import { chmod, mkdir } from "node:fs/promises";
import { JOB_LABEL, RUN_CONTAINER_PREFIX, RUN_LABEL } from "../docker/container-labels.ts";
import { MultiplexedDecoder } from "../docker/output.ts";
import {
  containerLogConfig,
  resolveLoggingDefaults,
  type LoggingDefaults,
} from "../service/logging.ts";

export { RUN_CONTAINER_PREFIX, RUN_LABEL };
export const DEFAULT_RUN_TIMEOUT_MS = 600_000;

const MEMORY_LIMIT_BYTES = 512 * 1024 * 1024;
const NANO_CPUS = 1_000_000_000;

export interface RunDeployContainerOptions {
  image: string;
  runId: string;
  /** Per-run token, revoked by the caller when the run ends. */
  token: string;
  /** Host path of the unpacked deploy package, mounted read-only at `/deploy`. */
  packageDir: string;
  /** Host path of the run's scratch folder, mounted at `/work`. */
  workDir: string;
  /** Host path of the socket directory, mounted at `/run/deployer`. */
  socketDir: string;
  timeoutMs?: number;
  onOutput?: (text: string) => void;
  /** Effective controller default log rotation for the run container. */
  loggingDefaults?: LoggingDefaults;
}

export const HARNESS_PATH = "/opt/deployer/harness.mjs";

export interface RunDeployContainerResult {
  exitCode: number | null;
  timedOut: boolean;
}

/**
 * Run the deploy code once, isolated.
 *
 * The run is an ephemeral container, not a Swarm service: no network, no Docker
 * socket, read-only root, a non-root user, and a wall-clock cap. Its only way
 * to act on the system is the internal socket, which reaches the controller.
 *
 * stdout/stderr and `meta.log` are both routed into the run log; ordering is
 * preserved because they share one sink.
 */
export async function runDeployContainer(
  docker: Docker,
  options: RunDeployContainerOptions,
): Promise<RunDeployContainerResult> {
  await mkdir(options.workDir, { recursive: true });
  // The run user (1000:1000) writes into /work; the controller owns the folder.
  await chmod(options.workDir, 0o777);
  const loggingDefaults = resolveLoggingDefaults(options.loggingDefaults);

  const container = await docker.createContainer({
    name: `${RUN_CONTAINER_PREFIX}${options.runId}`,
    Image: options.image,
    Cmd: ["node", "--enable-source-maps", HARNESS_PATH],
    WorkingDir: "/deploy",
    Labels: { [RUN_LABEL]: options.runId },
    Env: [
      "DEPLOYER_SOCKET=/run/deployer/deployer.sock",
      "DEPLOYER_PACKAGE_DIR=/deploy",
      `DEPLOYER_RUN_TOKEN=${options.token}`,
    ],
    Tty: false,
    User: "1000:1000",
    HostConfig: {
      NetworkMode: "none",
      ReadonlyRootfs: true,
      Tmpfs: { "/tmp": "rw,noexec,nosuid,size=64m" },
      CapDrop: ["ALL"],
      SecurityOpt: ["no-new-privileges"],
      Memory: MEMORY_LIMIT_BYTES,
      NanoCpus: NANO_CPUS,
      Binds: [
        `${options.packageDir}:/deploy:ro`,
        `${options.workDir}:/work`,
        `${options.socketDir}:/run/deployer`,
      ],
      LogConfig: containerLogConfig(loggingDefaults),
    },
  });

  let stream: NodeJS.ReadableStream | undefined;

  try {
    stream = await container.attach({ stream: true, stdout: true, stderr: true });
    const decoder = new MultiplexedDecoder(options.onOutput);
    stream.on("data", (chunk: Buffer) => decoder.push(chunk));
    stream.on("error", () => {
      // The container dying mid-stream is reported by the exit code below.
    });

    await container.start();

    const timeoutMs = options.timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS;
    const finished = await waitWithTimeout(container, timeoutMs);
    if (finished.timedOut) {
      await container.kill().catch(() => undefined);
      return { exitCode: finished.exitCode, timedOut: true };
    }

    return { exitCode: finished.exitCode, timedOut: false };
  } finally {
    if (stream && "destroy" in stream) {
      (stream as { destroy: () => void }).destroy();
    }
    await container.remove({ force: true }).catch(() => undefined);
  }
}

/** Remove run and job containers left behind by a controller crash. */
export async function removeOrphanRuns(docker: Docker): Promise<number> {
  const [runs, jobs] = await Promise.all([
    docker.listContainers({ all: true, filters: { label: [RUN_LABEL] } }),
    docker.listContainers({ all: true, filters: { label: [JOB_LABEL] } }),
  ]);
  const ids = new Set<string>();
  for (const container of [...runs, ...jobs]) {
    if (typeof container.Id === "string" && container.Id !== "") ids.add(container.Id);
  }

  await Promise.all(
    [...ids].map((id) =>
      docker
        .getContainer(id)
        .remove({ force: true })
        .catch(() => undefined),
    ),
  );

  return ids.size;
}

async function waitWithTimeout(
  container: { wait: () => Promise<{ StatusCode?: number }> },
  timeoutMs: number,
): Promise<{ exitCode: number | null; timedOut: boolean }> {
  const wait = container
    .wait()
    .then((result) => result.StatusCode ?? null)
    .catch(() => null);

  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
  });

  try {
    const outcome = await Promise.race([wait, timeout]);
    if (outcome === "timeout") {
      return { exitCode: null, timedOut: true };
    }
    return { exitCode: outcome, timedOut: false };
  } finally {
    clearTimeout(timer);
  }
}
