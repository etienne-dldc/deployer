import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type Docker from "dockerode";
import { afterEach, describe, expect, it } from "vitest";
import { runDeployContainer } from "./run.ts";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

function fakeDocker() {
  const creates: Docker.ContainerCreateOptions[] = [];
  const docker = {
    createContainer: async (options: Docker.ContainerCreateOptions) => {
      creates.push(options);
      return {
        attach: async () => Readable.from([]),
        start: async () => undefined,
        wait: async () => ({ StatusCode: 0 }),
        remove: async () => ({}),
      };
    },
  };
  return { docker: docker as unknown as Docker, creates };
}

async function runOptions() {
  const directory = await mkdtemp(join(tmpdir(), "deployer-run-"));
  directories.push(directory);
  return {
    image: "runner:test",
    runId: "run-1",
    token: "secret",
    packageDir: join(directory, "package"),
    workDir: join(directory, "work"),
    socketDir: join(directory, "socket"),
  };
}

describe("runDeployContainer", () => {
  it("applies bounded default json-file log config", async () => {
    const fake = fakeDocker();
    await runDeployContainer(fake.docker, await runOptions());

    expect(fake.creates[0]?.HostConfig?.LogConfig).toEqual({
      Type: "json-file",
      Config: { "max-size": String(10 * 1024 * 1024), "max-file": "3" },
    });
  });

  it("uses passed logging defaults", async () => {
    const fake = fakeDocker();
    await runDeployContainer(fake.docker, {
      ...(await runOptions()),
      loggingDefaults: { maxSizeBytes: 2 * 1024 * 1024, maxFiles: 4 },
    });

    expect(fake.creates[0]?.HostConfig?.LogConfig).toEqual({
      Type: "json-file",
      Config: { "max-size": String(2 * 1024 * 1024), "max-file": "4" },
    });
  });
});
