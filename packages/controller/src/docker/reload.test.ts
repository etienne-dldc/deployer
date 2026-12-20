import { Readable } from "node:stream";
import type Docker from "dockerode";
import { describe, expect, it } from "vitest";
import { execInService } from "./reload.ts";

interface FakeTask {
  Status?: {
    State?: string;
    ContainerStatus?: { ContainerID?: string };
  };
}

interface FakeContainerOptions {
  exitCode?: number | null;
  output?: string | Buffer;
}

interface FakeDockerOptions {
  tasks?: FakeTask[];
  containers?: Record<string, FakeContainerOptions>;
}

function fakeDocker(options: FakeDockerOptions = {}) {
  const listTaskCalls: unknown[] = [];
  const execCalls: { containerId: string; options: unknown }[] = [];
  const containers = options.containers ?? {};

  const docker = {
    listTasks: async (listOptions?: unknown) => {
      listTaskCalls.push(listOptions);
      return options.tasks ?? [];
    },
    getContainer: (containerId: string) => ({
      exec: async (execOptions: unknown) => {
        execCalls.push({ containerId, options: execOptions });
        const container = containers[containerId] ?? {};
        return {
          start: async () => {
            const output = container.output ?? "";
            const chunks = Array.isArray(output)
              ? output
              : [Buffer.isBuffer(output) ? output : Buffer.from(output)];
            return Readable.from(chunks);
          },
          inspect: async () => ({ ExitCode: container.exitCode ?? 0 }),
        };
      },
    }),
  };

  return {
    docker: docker as unknown as Docker,
    listTaskCalls,
    execCalls,
  };
}

function running(containerId: string): FakeTask {
  return { Status: { State: "running", ContainerStatus: { ContainerID: containerId } } };
}

describe("execInService", () => {
  it("runs the command in a running task and captures its output", async () => {
    const fake = fakeDocker({
      tasks: [running("container-1")],
      containers: { "container-1": { exitCode: 0, output: "reloaded\n" } },
    });

    await expect(execInService(fake.docker, "caddy", ["caddy", "reload"])).resolves.toBeUndefined();
    expect(fake.listTaskCalls).toEqual([
      { filters: { service: ["caddy"], "desired-state": ["running"] } },
    ]);
    expect(fake.execCalls).toEqual([
      {
        containerId: "container-1",
        options: {
          Cmd: ["caddy", "reload"],
          AttachStdout: true,
          AttachStderr: true,
          Tty: false,
        },
      },
    ]);
  });

  it("runs the command in every currently-running task", async () => {
    const fake = fakeDocker({
      tasks: [
        running("container-1"),
        { Status: { State: "pending", ContainerStatus: { ContainerID: "container-pending" } } },
        running("container-2"),
        { Status: { State: "pending" } },
      ],
      containers: {
        "container-1": { exitCode: 0 },
        "container-2": { exitCode: 0 },
      },
    });

    await expect(execInService(fake.docker, "web", ["reload"])).resolves.toBeUndefined();
    expect(fake.execCalls.map((call) => call.containerId)).toEqual(["container-1", "container-2"]);
  });

  it("rejects with the exit code and output when an exec exits non-zero", async () => {
    const fake = fakeDocker({
      tasks: [running("caddy-1")],
      containers: {
        "caddy-1": { exitCode: 1, output: "Error: adapting config: invalid Caddyfile\n" },
      },
    });

    await expect(execInService(fake.docker, "caddy", ["caddy", "reload"])).rejects.toThrow(
      /reload command failed for service "caddy"[\s\S]*caddy-1[\s\S]*code 1[\s\S]*invalid Caddyfile/,
    );
  });

  it("still runs the other tasks before reporting a failure", async () => {
    const fake = fakeDocker({
      tasks: [running("one"), running("two")],
      containers: {
        one: { exitCode: 0 },
        two: { exitCode: 2, output: "boom\n" },
      },
    });

    await expect(execInService(fake.docker, "web", ["reload"])).rejects.toThrow(/boom/);
    expect(fake.execCalls.map((call) => call.containerId)).toEqual(["one", "two"]);
  });

  it("rejects when there is no running task to reload", async () => {
    const empty = fakeDocker({ tasks: [] });
    await expect(execInService(empty.docker, "caddy", ["reload"])).rejects.toThrow(
      /no running task/,
    );

    const pending = fakeDocker({
      tasks: [{ Status: { State: "pending" } }],
    });
    await expect(execInService(pending.docker, "caddy", ["reload"])).rejects.toThrow(
      /no running task/,
    );
    expect(pending.execCalls).toEqual([]);
  });

  it("decodes Docker's multiplexed stdout/stderr frames", async () => {
    const frame = (streamType: number, text: string): Buffer => {
      const payload = Buffer.from(text, "utf8");
      const header = Buffer.alloc(8);
      header[0] = streamType;
      header.writeUInt32BE(payload.length, 4);
      return Buffer.concat([header, payload]);
    };
    const output = Buffer.concat([frame(1, "out\n"), frame(2, "err\n")]);
    const fake = fakeDocker({
      tasks: [running("c1")],
      containers: { c1: { exitCode: 1, output } },
    });

    await expect(execInService(fake.docker, "web", ["reload"])).rejects.toThrow(/out[\s\S]*err/);
  });
});
