import type Docker from "dockerode";

interface SwarmTask {
  Status?: {
    State?: string;
    ContainerStatus?: {
      ContainerID?: string;
    };
  };
}

interface ExecResult {
  exitCode: number | null;
  output: string;
}

/**
 * Run a command in every currently-running task of a service.
 *
 * Files-only updates rewrite the host files in place and use this instead of
 * rolling the service. If any task has no running container or any exec exits
 * non-zero, fail with the captured output so the operator can see why.
 */
export async function execInService(
  docker: Docker,
  serviceName: string,
  command: string[],
): Promise<void> {
  const tasks = (await docker.listTasks({
    filters: { service: [serviceName], "desired-state": ["running"] },
  })) as SwarmTask[];

  const containerIds: string[] = [];
  const seen = new Set<string>();
  for (const task of tasks) {
    if (task.Status?.State !== "running") continue;
    const containerId = task.Status?.ContainerStatus?.ContainerID;
    if (typeof containerId !== "string" || containerId === "") continue;
    if (seen.has(containerId)) continue;
    seen.add(containerId);
    containerIds.push(containerId);
  }

  if (containerIds.length === 0) {
    throw new Error(`service "${serviceName}" has no running task to reload`);
  }

  const failures: string[] = [];
  for (const containerId of containerIds) {
    try {
      const result = await execInContainer(docker, containerId, command);
      if (result.exitCode !== 0) {
        failures.push(describeFailure(containerId, result.exitCode, result.output));
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failures.push(`container ${containerId}: ${message}`);
    }
  }

  if (failures.length > 0) {
    throw new Error(`reload command failed for service "${serviceName}":\n${failures.join("\n")}`);
  }
}

async function execInContainer(
  docker: Docker,
  containerId: string,
  command: string[],
): Promise<ExecResult> {
  const exec = await docker.getContainer(containerId).exec({
    Cmd: [...command],
    AttachStdout: true,
    AttachStderr: true,
    Tty: false,
  });

  const stream = await exec.start({ Detach: false, Tty: false });
  const buffer = await collectStream(stream);
  const output = decodeDockerStream(buffer);
  const info = await exec.inspect();
  return { exitCode: info.ExitCode, output };
}

function collectStream(
  stream: NodeJS.ReadableStream & { readableEnded?: boolean },
): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let settled = false;

    const finish = (): void => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    };
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      reject(error);
    };

    stream.on("data", (chunk: Buffer | string) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    stream.once("end", finish);
    stream.once("close", finish);
    stream.once("error", fail);

    if (stream.readableEnded === true) finish();
  });
}

/**
 * Docker's non-TTY exec stream is multiplexed in 8-byte framed chunks. Decode
 * those frames, but also accept a plain stream (tests / TTY execs).
 */
function decodeDockerStream(buffer: Buffer): string {
  if (buffer.length < 8) return buffer.toString("utf8");

  let offset = 0;
  const payloads: Buffer[] = [];
  while (offset < buffer.length) {
    if (offset + 8 > buffer.length) return buffer.toString("utf8");
    const streamType = buffer[offset]!;
    if (
      (streamType !== 0 && streamType !== 1 && streamType !== 2) ||
      buffer[offset + 1] !== 0 ||
      buffer[offset + 2] !== 0 ||
      buffer[offset + 3] !== 0
    ) {
      return buffer.toString("utf8");
    }
    const size = buffer.readUInt32BE(offset + 4);
    if (offset + 8 + size > buffer.length) return buffer.toString("utf8");
    payloads.push(buffer.subarray(offset + 8, offset + 8 + size));
    offset += 8 + size;
  }

  return Buffer.concat(payloads).toString("utf8");
}

function describeFailure(containerId: string, exitCode: number | null, output: string): string {
  const trimmed = output.trim();
  const code = exitCode === null ? "null" : String(exitCode);
  return `container ${containerId} exited with code ${code}${trimmed === "" ? "" : `: ${trimmed}`}`;
}
