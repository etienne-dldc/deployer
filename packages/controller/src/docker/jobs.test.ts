import { Readable } from "node:stream";
import type Docker from "dockerode";
import { describe, expect, it } from "vitest";
import type { JobRunOptions } from "@dldc/deployer-sdk";
import type { DockerAuthStore } from "./auth.ts";
import { createJobManager, MAX_JOB_OUTPUT_BYTES } from "./jobs.ts";

const RUNNER_IMAGE = "deployer-runner-base:test";

function dockerError(statusCode: number, message: string): Error {
  return Object.assign(new Error(message), { statusCode, json: { message } });
}

function frame(text: string, type: 1 | 2 = 1): Buffer {
  const payload = Buffer.from(text, "utf8");
  const header = Buffer.alloc(8);
  header[0] = type;
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

interface FakeJobOptions {
  imageExists?: boolean;
  exitCode?: number | null;
  neverWait?: boolean;
  startError?: Error;
  attachError?: Error;
  output?: string;
  helperExitCode?: number;
  runnerImage?: string;
}

function fakeDocker(options: FakeJobOptions = {}) {
  const events: string[] = [];
  const jobCreates: Docker.ContainerCreateOptions[] = [];
  const helperCreates: Docker.ContainerCreateOptions[] = [];
  const removed: { name?: string; options: unknown }[] = [];
  const pulled: { ref: string; auth: unknown }[] = [];
  let killed = 0;
  let currentJob: Docker.ContainerCreateOptions | undefined;
  let docker: Docker;

  const imageExists = options.imageExists ?? true;

  const pull = function pull(
    ref: string,
    optsOrCallback: unknown,
    maybeCallback?: unknown,
    maybeAuth?: unknown,
  ) {
    const callback =
      typeof optsOrCallback === "function"
        ? (optsOrCallback as (error: Error | null, stream: unknown) => void)
        : (maybeCallback as (error: Error | null, stream: unknown) => void);
    const auth = typeof optsOrCallback === "function" ? undefined : maybeAuth;
    pulled.push({ ref, auth });
    callback?.(null, Readable.from(['{"status":"pulling"}\n']));
  };

  docker = {
    getImage: (name: string) => ({
      inspect: async () => {
        if (!imageExists) throw dockerError(404, `no such image: ${name}`);
        return { RepoDigests: [] };
      },
    }),
    pull: pull as unknown as Docker["pull"],
    createContainer: async (createOptions: Docker.ContainerCreateOptions) => {
      const isHelper =
        createOptions.Image === (options.runnerImage ?? RUNNER_IMAGE) &&
        createOptions.User === "0:0";
      if (isHelper) {
        helperCreates.push(createOptions);
        events.push("helper-create");
        return helperContainer();
      }

      currentJob = createOptions;
      jobCreates.push(createOptions);
      events.push("job-create");
      return jobContainer(createOptions);
    },
    getContainer: () => ({
      remove: async () => undefined,
    }),
  } as unknown as Docker;

  function helperContainer() {
    return {
      start: async () => {
        events.push("helper-start");
      },
      wait: async () => {
        events.push("helper-wait");
        return { StatusCode: options.helperExitCode ?? 0 };
      },
      remove: async (removeOptions: unknown) => {
        events.push("helper-remove");
        removed.push({ options: removeOptions });
        return {};
      },
    };
  }

  function jobContainer(createOptions: Docker.ContainerCreateOptions) {
    let streamIndex = 0;
    return {
      attach: async () => {
        events.push("job-attach");
        if (options.attachError) throw options.attachError;
        const output = options.output ?? "";
        streamIndex += 1;
        return Readable.from(output === "" ? [] : [frame(output, streamIndex === 1 ? 1 : 2)]);
      },
      start: async () => {
        events.push("job-start");
        if (options.startError) throw options.startError;
      },
      wait: async () => {
        events.push("job-wait");
        if (options.neverWait) return await new Promise<never>(() => undefined);
        return { StatusCode: options.exitCode === undefined ? 0 : options.exitCode };
      },
      kill: async () => {
        killed += 1;
        events.push("job-kill");
        return {};
      },
      remove: async (removeOptions: unknown) => {
        events.push("job-remove");
        removed.push({ name: createOptions.name, options: removeOptions });
        return {};
      },
    };
  }

  return {
    docker,
    events,
    jobCreates,
    helperCreates,
    removed,
    pulled,
    get killed() {
      return killed;
    },
    get jobCreate() {
      return currentJob;
    },
  };
}

function context() {
  const lines: { level: string; message: string }[] = [];
  return {
    runId: "run-1",
    log: (level: string, message: string) => lines.push({ level, message }),
    lines,
  };
}

const baseOptions: JobRunOptions = {
  image: "alpine:3.22",
  command: ["sh", "-c", "echo hello"],
};

describe("createJobManager", () => {
  it("runs a job with env, networks and mounts, streams output, and removes it", async () => {
    const fake = fakeDocker({ imageExists: false, output: "hello\nworld\n" });
    const auth = { username: "user", password: "secret", serveraddress: "ghcr.io" };
    const dockerAuth: DockerAuthStore = {
      authForImage: (image) => (image.startsWith("ghcr.io/") ? auth : undefined),
      authenticate: () => undefined,
    };
    const job = createJobManager(fake.docker, {
      runnerImage: RUNNER_IMAGE,
      dockerAuth,
    });
    const log = context();

    const result = await job.run(
      {
        image: "ghcr.io/owner/tool:latest",
        command: ["sh", "-c", "echo hello"],
        env: [
          { name: "TOKEN", value: "super-secret" },
          { name: "ALPHA", value: "1" },
        ],
        labels: [{ name: "app", value: "backup" }],
        networks: [{ name: "apps", aliases: ["tool"] }, { name: "backup" }],
        mounts: [
          { type: "bind", source: "/src/data/backups", target: "/backup" },
          { type: "volume", source: "cache", target: "/cache", readOnly: true },
        ],
        timeoutMs: 5_000,
      },
      log,
    );

    expect(result).toEqual({ exitCode: 0, output: "hello\nworld\n" });
    expect(log.lines).toEqual([
      { level: "info", message: "hello" },
      { level: "info", message: "world" },
    ]);
    expect(JSON.stringify(log.lines)).not.toContain("super-secret");

    // Bind mount source preparation happens before the job is created.
    expect(fake.events.slice(0, 4)).toEqual([
      "helper-create",
      "helper-start",
      "helper-wait",
      "helper-remove",
    ]);
    expect(fake.helperCreates).toEqual([
      {
        Image: RUNNER_IMAGE,
        Cmd: [
          "sh",
          "-c",
          'mkdir -p -m 0777 "$@" && chmod 0777 "$@"',
          "sh",
          "/host/src/data/backups",
        ],
        User: "0:0",
        HostConfig: {
          NetworkMode: "none",
          Binds: ["/:/host:rw"],
          LogConfig: {
            Type: "json-file",
            Config: { "max-size": String(10 * 1024 * 1024), "max-file": "3" },
          },
        },
      },
    ]);

    // Missing local images are pulled with the controller's registry auth.
    expect(fake.pulled).toEqual([{ ref: "ghcr.io/owner/tool:latest", auth }]);

    expect(fake.jobCreate).toMatchObject({
      Image: "ghcr.io/owner/tool:latest",
      Cmd: ["sh", "-c", "echo hello"],
      Env: ["ALPHA=1", "TOKEN=super-secret"],
      Labels: {
        app: "backup",
        "com.deployer.run": "run-1",
        "com.deployer.job": "run-1",
      },
      HostConfig: {
        NetworkMode: "apps",
        Mounts: [
          { Type: "bind", Source: "/src/data/backups", Target: "/backup" },
          { Type: "volume", Source: "cache", Target: "/cache", ReadOnly: true },
        ],
        LogConfig: {
          Type: "json-file",
          Config: { "max-size": String(10 * 1024 * 1024), "max-file": "3" },
        },
      },
      NetworkingConfig: {
        EndpointsConfig: {
          apps: { Aliases: ["tool"] },
          backup: {},
        },
      },
    });
    expect(fake.jobCreate?.name).toMatch(/^deployer-job-run-1-[0-9a-f]{8}$/);
    expect(fake.removed).toEqual([
      { options: { force: true } },
      { name: fake.jobCreate?.name, options: { force: true } },
    ]);
    expect(fake.events.slice(-4)).toEqual(["job-attach", "job-start", "job-wait", "job-remove"]);
  });

  it("re-ensures bind mount sources before every job, even after a previous success", async () => {
    const fake = fakeDocker({ imageExists: true });
    const job = createJobManager(fake.docker, { runnerImage: RUNNER_IMAGE });
    const withBind: JobRunOptions = {
      ...baseOptions,
      mounts: [{ type: "bind", source: "/src/data/restore", target: "/restore" }],
    };

    await job.run(withBind, context());
    expect(fake.helperCreates).toHaveLength(1);

    // The host directory may be deleted and recreated with wrong (0755)
    // permissions between runs. The next job must run the idempotent
    // mkdir/chmod helper again instead of trusting the earlier success.
    await job.run(withBind, context());

    expect(fake.helperCreates).toHaveLength(2);
    for (const create of fake.helperCreates) {
      expect(create.Cmd).toEqual([
        "sh",
        "-c",
        'mkdir -p -m 0777 "$@" && chmod 0777 "$@"',
        "sh",
        "/host/src/data/restore",
      ]);
    }
    expect(fake.events.filter((event) => event === "helper-create")).toHaveLength(2);
  });

  it("ensures nested bind mount source paths before running a job", async () => {
    const fake = fakeDocker({ imageExists: true });
    const job = createJobManager(fake.docker, { runnerImage: RUNNER_IMAGE });

    await job.run(
      {
        ...baseOptions,
        mounts: [{ type: "bind", source: "/src/data/agent/uploads", target: "/uploads" }],
      },
      context(),
    );

    expect(fake.helperCreates).toHaveLength(1);
    expect(fake.helperCreates[0]?.Cmd).toEqual([
      "sh",
      "-c",
      'mkdir -p -m 0777 "$@" && chmod 0777 "$@"',
      "sh",
      "/host/src/data/agent/uploads",
    ]);
    expect(fake.jobCreate?.HostConfig?.Mounts).toEqual([
      { Type: "bind", Source: "/src/data/agent/uploads", Target: "/uploads" },
    ]);
  });

  it("uses a local image without pulling it", async () => {
    const fake = fakeDocker({ imageExists: true });
    const job = createJobManager(fake.docker, { runnerImage: RUNNER_IMAGE });

    await expect(job.run(baseOptions, context())).resolves.toEqual({
      exitCode: 0,
      output: "",
    });
    expect(fake.pulled).toEqual([]);
    expect(fake.jobCreate?.HostConfig).toEqual({
      LogConfig: {
        Type: "json-file",
        Config: { "max-size": String(10 * 1024 * 1024), "max-file": "3" },
      },
    });
    expect(fake.jobCreate?.Env).toBeUndefined();
    expect(fake.jobCreate?.NetworkingConfig).toBeUndefined();
  });

  it("applies configured log rotation limits to job containers", async () => {
    const fake = fakeDocker({ imageExists: true });
    const job = createJobManager(fake.docker, {
      runnerImage: RUNNER_IMAGE,
      loggingDefaults: { maxSizeBytes: 2 * 1024 * 1024, maxFiles: 5 },
    });

    await job.run(baseOptions, context());
    expect(fake.jobCreate?.HostConfig?.LogConfig).toEqual({
      Type: "json-file",
      Config: { "max-size": String(2 * 1024 * 1024), "max-file": "5" },
    });
  });

  it("rejects on non-zero exit and still removes the container", async () => {
    const fake = fakeDocker({ exitCode: 7, output: "dump failed\n" });
    const job = createJobManager(fake.docker, { runnerImage: RUNNER_IMAGE });
    const log = context();

    await expect(job.run(baseOptions, log)).rejects.toThrow('job "alpine:3.22" exited with code 7');
    expect(log.lines).toEqual([{ level: "info", message: "dump failed" }]);
    expect(fake.removed).toEqual([{ name: fake.jobCreate?.name, options: { force: true } }]);
  });

  it("kills and rejects on timeout, then removes the container", async () => {
    const fake = fakeDocker({ neverWait: true });
    const job = createJobManager(fake.docker, {
      runnerImage: RUNNER_IMAGE,
      maxTimeoutMs: 20,
    });

    await expect(job.run({ ...baseOptions, timeoutMs: 5_000 }, context())).rejects.toThrow(
      'job "alpine:3.22" timed out after 20ms',
    );
    expect(fake.killed).toBe(1);
    expect(fake.events).toContain("job-kill");
    expect(fake.removed).toEqual([{ name: fake.jobCreate?.name, options: { force: true } }]);
  });

  it("removes the container when start fails and propagates the error", async () => {
    const fake = fakeDocker({ startError: new Error("start boom") });
    const job = createJobManager(fake.docker, { runnerImage: RUNNER_IMAGE });

    await expect(job.run(baseOptions, context())).rejects.toThrow("start boom");
    expect(fake.removed).toEqual([{ name: fake.jobCreate?.name, options: { force: true } }]);
  });

  it("bounds captured output while still streaming lines to the log", async () => {
    const longLine = "x".repeat(MAX_JOB_OUTPUT_BYTES + 100);
    const fake = fakeDocker({ output: `${longLine}\n` });
    const job = createJobManager(fake.docker, { runnerImage: RUNNER_IMAGE });
    const log = context();

    const result = await job.run(baseOptions, log);
    expect(result.output).toContain("[output truncated]");
    expect(result.output.length).toBeLessThan(longLine.length + 30);
    expect(log.lines).toEqual([{ level: "info", message: longLine }]);
  });

  it("validates input before touching Docker", async () => {
    const fake = fakeDocker();
    const job = createJobManager(fake.docker, { runnerImage: RUNNER_IMAGE });

    const cases: [unknown, RegExp][] = [
      [null, /job options must be an object/],
      [{ image: "" }, /job image must be a non-empty string/],
      [{ image: "nginx", extra: true }, /unknown field "extra"/],
      [{ image: "nginx", command: ["ok", 1] }, /command must be an array of strings/],
      [
        {
          image: "nginx",
          env: [
            { name: "A", value: "1" },
            { name: "A", value: "2" },
          ],
        },
        /duplicate job env var name "A"/,
      ],
      [{ image: "nginx", labels: [{ name: "com.deployer.run", value: "x" }] }, /reserved/],
      [{ image: "nginx", networks: [{ name: "bad name" }] }, /invalid job network name/],
      [
        { image: "nginx", mounts: [{ type: "bind", source: "relative", target: "/data" }] },
        /invalid bind mount source/,
      ],
      [
        { image: "nginx", mounts: [{ type: "bind", source: "/src/../data", target: "/data" }] },
        /must be normalized/,
      ],
      [
        { image: "nginx", mounts: [{ type: "bind", source: "/src/data", target: "data" }] },
        /invalid mount target/,
      ],
      [{ image: "nginx", timeoutMs: 0 }, /timeoutMs must be a positive integer/],
    ];

    for (const [input, pattern] of cases) {
      await expect(job.run(input as JobRunOptions, context())).rejects.toThrow(pattern);
    }
    expect(fake.jobCreates).toEqual([]);
    expect(fake.helperCreates).toEqual([]);
    expect(fake.pulled).toEqual([]);
  });
});
