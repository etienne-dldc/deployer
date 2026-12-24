import type Docker from "dockerode";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type {
  JobRunOptions,
  JobRunResult,
  LogLevel,
  ServiceMount,
  ServiceNetwork,
} from "@dldc/deployer-sdk";
import { bindMountSources, ensureBindMountSources, validateMounts } from "./binds.ts";
import type { DockerAuthStore } from "./auth.ts";
import { JOB_CONTAINER_PREFIX, JOB_LABEL, RUN_LABEL } from "./container-labels.ts";
import {
  containerLogConfig,
  resolveLoggingDefaults,
  type LoggingDefaults,
} from "../service/logging.ts";
import { pullImageWithAuth } from "./images.ts";
import { MultiplexedDecoder } from "./output.ts";

export const DEFAULT_JOB_TIMEOUT_MS = 300_000;
export const MAX_JOB_OUTPUT_BYTES = 256 * 1024;

const RESERVED_LABEL_PREFIX = "com.deployer.";
const NETWORK_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export interface JobRunContext {
  runId: string;
  /** Run log sink; job stdout/stderr lines are forwarded here. */
  log: (level: LogLevel, message: string) => void;
}

export interface JobManager {
  /** Run one ephemeral container, stream its output, and always remove it. */
  run(options: JobRunOptions, context: JobRunContext): Promise<JobRunResult>;
}

export interface JobManagerOptions {
  /** Image used for the one-shot bind-mount directory helper. */
  runnerImage: string;
  /** Registry credentials used when a job image must be pulled. */
  dockerAuth?: DockerAuthStore;
  /** Controller-wide cap applied to every job timeout. */
  maxTimeoutMs?: number;
  /** Effective controller default log rotation for job containers. */
  loggingDefaults?: LoggingDefaults;
}

/**
 * Ephemeral one-shot containers behind `ctx.job.run`.
 *
 * Jobs are plain Docker containers, not Swarm services: they can attach to
 * requested networks, bind/volume mount host paths, and run a finite command.
 * Output is streamed into the owning deploy run's log, env values are never
 * logged, and the container is removed in `finally` even on failure/timeout.
 */
export function createJobManager(docker: Docker, managerOptions: JobManagerOptions): JobManager {
  const ensuredBindSources = new Set<string>();
  const loggingDefaults = resolveLoggingDefaults(managerOptions.loggingDefaults);
  const maxTimeoutMs = managerOptions.maxTimeoutMs ?? 600_000;

  return {
    async run(input, context) {
      const options = validateJobOptions(input);
      const timeoutMs = Math.min(
        options.timeoutMs ?? Math.min(DEFAULT_JOB_TIMEOUT_MS, maxTimeoutMs),
        maxTimeoutMs,
      );

      const bindSources = bindMountSources(options.mounts);
      await ensureBindMountSources(
        docker,
        managerOptions.runnerImage,
        bindSources,
        ensuredBindSources,
        loggingDefaults,
      );
      await ensureImageAvailable(docker, options.image, managerOptions.dockerAuth);

      const containerName = `${JOB_CONTAINER_PREFIX}${safeName(context.runId)}-${randomUUID().slice(0, 8)}`;
      const labels: Record<string, string> = {
        ...options.labels,
        [RUN_LABEL]: context.runId,
        [JOB_LABEL]: context.runId,
      };
      const env = normalizeEnv(options.env);
      const mounts = options.mounts.map(toDockerMount);
      const networks = options.networks;
      const firstNetwork = networks[0]?.name;

      const hostConfig: Docker.HostConfig = {
        ...(firstNetwork === undefined ? {} : { NetworkMode: firstNetwork }),
        ...(mounts.length === 0 ? {} : { Mounts: mounts }),
        LogConfig: containerLogConfig(loggingDefaults),
      };
      const networkingConfig: Docker.ContainerCreateOptions["NetworkingConfig"] =
        networks.length === 0
          ? undefined
          : {
              EndpointsConfig: Object.fromEntries(
                networks.map((network) => [
                  network.name,
                  network.aliases !== undefined && network.aliases.length > 0
                    ? { Aliases: [...network.aliases] }
                    : {},
                ]),
              ),
            };

      const container = await docker.createContainer({
        name: containerName,
        Image: options.image,
        ...(options.command.length === 0 ? {} : { Cmd: [...options.command] }),
        ...(env.length === 0 ? {} : { Env: env }),
        Labels: labels,
        Tty: false,
        HostConfig: hostConfig,
        ...(networkingConfig === undefined ? {} : { NetworkingConfig: networkingConfig }),
      });

      const output = new JobOutput(context.log);
      let stream: NodeJS.ReadableStream | undefined;
      let streamClosed: Promise<void> | undefined;

      try {
        stream = await container.attach({ stream: true, stdout: true, stderr: true });
        const decoder = new MultiplexedDecoder((text) => output.push(text));
        stream.on("data", (chunk: Buffer) => decoder.push(chunk));
        streamClosed = new Promise<void>((resolve) => {
          const done = () => resolve();
          stream?.once("end", done);
          stream?.once("close", done);
          stream?.once("error", done);
        });
        stream.on("error", () => {
          // The container dying mid-stream is reported by the exit code below.
        });

        await container.start();

        const finished = await waitWithTimeout(container, timeoutMs);
        if (finished.timedOut) {
          await container.kill().catch(() => undefined);
          await settleStream(streamClosed);
          output.flush();
          throw new Error(
            `job ${JSON.stringify(options.image)} timed out after ${String(timeoutMs)}ms`,
          );
        }
        await settleStream(streamClosed);
        output.flush();

        if (finished.exitCode !== 0) {
          throw new Error(
            `job ${JSON.stringify(options.image)} exited with code ${String(finished.exitCode ?? "unknown")}`,
          );
        }

        return { exitCode: finished.exitCode, output: output.value() };
      } finally {
        output.flush();
        if (stream && "destroy" in stream) {
          (stream as { destroy: () => void }).destroy();
        }
        await container.remove({ force: true }).catch(() => undefined);
      }
    },
  };
}

interface ValidatedJobOptions {
  image: string;
  command: string[];
  env: { name: string; value: string }[];
  labels: Record<string, string>;
  networks: ServiceNetwork[];
  mounts: ServiceMount[];
  timeoutMs: number | undefined;
}

function validateJobOptions(input: unknown): ValidatedJobOptions {
  if (!isRecord(input)) {
    throw new Error("job options must be an object");
  }
  const allowed = new Set(["image", "command", "env", "labels", "networks", "mounts", "timeoutMs"]);
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) {
      throw new Error(`job options: unknown field ${JSON.stringify(key)}`);
    }
  }

  const image = input.image;
  if (typeof image !== "string" || image.trim() === "") {
    throw new Error("job image must be a non-empty string");
  }
  if (/\s/.test(image)) {
    throw new Error("job image must not contain whitespace");
  }

  const command = input.command === undefined ? [] : input.command;
  if (!Array.isArray(command) || !command.every((part) => typeof part === "string")) {
    throw new Error("job command must be an array of strings");
  }

  const env = validateEnv(input.env);
  const labels = validateLabels(input.labels);
  const networks = validateNetworks(input.networks);
  const mounts = validateJobMounts(input.mounts);
  const timeoutMs = validateTimeout(input.timeoutMs);

  return {
    image,
    command: [...command],
    env,
    labels,
    networks,
    mounts,
    timeoutMs,
  };
}

function validateEnv(raw: unknown): { name: string; value: string }[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new Error("job env must be an array of { name, value }");
  }
  const seen = new Set<string>();
  const entries: { name: string; value: string }[] = [];
  for (const entry of raw) {
    if (!isRecord(entry) || typeof entry.name !== "string" || typeof entry.value !== "string") {
      throw new Error("job env entries must be { name, value } strings");
    }
    if (entry.name === "") {
      throw new Error("job env var name must not be empty");
    }
    if (seen.has(entry.name)) {
      throw new Error(`duplicate job env var name ${JSON.stringify(entry.name)}`);
    }
    seen.add(entry.name);
    entries.push({ name: entry.name, value: entry.value });
  }
  return entries.sort((a, b) => compareText(a.name, b.name));
}

function validateLabels(raw: unknown): Record<string, string> {
  if (raw === undefined) return {};
  if (!Array.isArray(raw)) {
    throw new Error("job labels must be an array of { name, value }");
  }
  const map: Record<string, string> = {};
  for (const entry of raw) {
    if (!isRecord(entry) || typeof entry.name !== "string" || typeof entry.value !== "string") {
      throw new Error("job label entries must be { name, value } strings");
    }
    if (entry.name === "") {
      throw new Error("job label name must not be empty");
    }
    if (entry.name.startsWith(RESERVED_LABEL_PREFIX)) {
      throw new Error(
        `labels starting with ${JSON.stringify(RESERVED_LABEL_PREFIX)} are reserved for the deployer (got ${JSON.stringify(entry.name)})`,
      );
    }
    if (Object.hasOwn(map, entry.name)) {
      throw new Error(`duplicate job label name ${JSON.stringify(entry.name)}`);
    }
    map[entry.name] = entry.value;
  }
  return map;
}

function validateNetworks(raw: unknown): ServiceNetwork[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new Error("job networks must be an array of { name, aliases? }");
  }
  const seen = new Set<string>();
  const networks: ServiceNetwork[] = [];
  for (const entry of raw) {
    if (!isRecord(entry) || typeof entry.name !== "string") {
      throw new Error("job network entries must be { name, aliases? }");
    }
    if (!NETWORK_NAME.test(entry.name)) {
      throw new Error(
        `invalid job network name ${JSON.stringify(entry.name)}; expected ${NETWORK_NAME.source}`,
      );
    }
    if (seen.has(entry.name)) {
      throw new Error(`duplicate job network name ${JSON.stringify(entry.name)}`);
    }
    seen.add(entry.name);
    if (
      entry.aliases !== undefined &&
      (!Array.isArray(entry.aliases) ||
        !entry.aliases.every((alias) => typeof alias === "string" && alias !== ""))
    ) {
      throw new Error("job network aliases must be an array of non-empty strings");
    }
    networks.push({
      name: entry.name,
      ...(entry.aliases === undefined ? {} : { aliases: [...entry.aliases] }),
    });
  }
  return networks;
}

function validateJobMounts(raw: unknown): ServiceMount[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new Error("job mounts must be an array of { type, source, target, readOnly? }");
  }
  const mounts: ServiceMount[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) {
      throw new Error("job mount entries must be objects");
    }
    const { type, source, target, readOnly } = entry;
    if (
      (type !== "bind" && type !== "volume") ||
      typeof source !== "string" ||
      typeof target !== "string" ||
      (readOnly !== undefined && typeof readOnly !== "boolean")
    ) {
      throw new Error('job mounts must be { type: "bind" | "volume", source, target, readOnly? }');
    }
    mounts.push({
      type,
      source,
      target,
      ...(readOnly === undefined ? {} : { readOnly }),
    });
  }
  validateMounts(mounts);
  return mounts;
}

function validateTimeout(raw: unknown): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1) {
    throw new Error("job timeoutMs must be a positive integer");
  }
  return raw;
}

function normalizeEnv(env: { name: string; value: string }[]): string[] {
  return env.map((entry) => `${entry.name}=${entry.value}`);
}

function toDockerMount(mount: ServiceMount): Docker.MountSettings {
  return {
    Type: mount.type,
    Source: mount.source,
    Target: mount.target,
    ...(mount.readOnly === true ? { ReadOnly: true } : {}),
  };
}

async function ensureImageAvailable(
  docker: Docker,
  image: string,
  dockerAuth: DockerAuthStore | undefined,
): Promise<void> {
  try {
    await docker.getImage(image).inspect();
    return;
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
  await pullImageWithAuth(docker, image, dockerAuth?.authForImage(image));
}

function isNotFound(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const dockerError = error as {
    statusCode?: number;
    json?: { message?: string };
    reason?: string;
    message?: string;
  };
  if (dockerError.statusCode === 404) return true;
  const text = dockerError.json?.message ?? dockerError.reason ?? dockerError.message ?? "";
  return /\bnot found\b|\bno such image\b/i.test(text);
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

async function settleStream(streamClosed: Promise<void> | undefined): Promise<void> {
  if (streamClosed === undefined) return;
  await Promise.race([streamClosed, delay(1_000)]);
}

class JobOutput {
  readonly #log: (level: LogLevel, message: string) => void;
  readonly #chunks: string[] = [];
  #size = 0;
  #truncated = false;
  #line = "";

  constructor(log: (level: LogLevel, message: string) => void) {
    this.#log = log;
  }

  push(text: string): void {
    if (text === "") return;
    this.#capture(text);
    this.#line += text;
    let newline = this.#line.indexOf("\n");
    while (newline !== -1) {
      const line = this.#line.slice(0, newline).replace(/\r$/, "");
      this.#line = this.#line.slice(newline + 1);
      this.emitLine(line);
      newline = this.#line.indexOf("\n");
    }
  }

  flush(): void {
    if (this.#line === "") return;
    const line = this.#line.replace(/\r$/, "");
    this.#line = "";
    this.emitLine(line);
  }

  value(): string {
    const text = this.#chunks.join("");
    return this.#truncated ? `${text}\n[output truncated]\n` : text;
  }

  #capture(text: string): void {
    if (this.#size >= MAX_JOB_OUTPUT_BYTES) {
      this.#truncated = true;
      return;
    }
    const remaining = MAX_JOB_OUTPUT_BYTES - this.#size;
    const slice = text.length > remaining ? text.slice(0, remaining) : text;
    this.#chunks.push(slice);
    this.#size += slice.length;
    if (slice.length < text.length) this.#truncated = true;
  }

  private emitLine(line: string): void {
    if (line === "") return;
    this.#log("info", line);
  }
}

function safeName(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9_.-]/g, "-").replace(/^-+|-+$/g, "");
  return cleaned.slice(0, 48) === "" ? "run" : cleaned.slice(0, 48);
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
