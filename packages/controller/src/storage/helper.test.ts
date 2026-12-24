import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import type Docker from "dockerode";
import { afterEach, describe, expect, it } from "vitest";
import {
  createDockerStorageHelper,
  MAX_VOLUME_INSPECT_DEPTH,
  MAX_VOLUME_INSPECT_ENTRIES,
  MAX_VOLUME_INSPECT_SCAN_ENTRIES,
  STORAGE_HELPER_CONTAINER_PREFIX,
  STORAGE_HELPER_RESULT_MARKER,
  STORAGE_HELPER_SCRIPT,
} from "./helper.ts";

const execFileAsync = promisify(execFile);
const directories: string[] = [];
const DAY_MS = 24 * 60 * 60 * 1000;
const NOW_MS = Date.UTC(2026, 0, 10, 12, 0, 0);

async function tempDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "deployer-storage-helper-"));
  directories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function runScript(
  hostPrefix: string,
  mode: "usage" | "prune" | "volume-inspect",
  payload: Record<string, unknown>,
): Promise<any> {
  const { stdout } = await execFileAsync(
    process.execPath,
    ["-e", STORAGE_HELPER_SCRIPT, hostPrefix, mode, JSON.stringify(payload)],
    { maxBuffer: 4 * 1024 * 1024 },
  );
  const markerIndex = stdout.lastIndexOf(STORAGE_HELPER_RESULT_MARKER);
  expect(markerIndex).toBeGreaterThanOrEqual(0);
  const line = stdout.slice(markerIndex + STORAGE_HELPER_RESULT_MARKER.length).trim();
  return JSON.parse(line) as unknown;
}

async function writeWithMtime(path: string, content: string, mtimeMs: number): Promise<void> {
  await writeFile(path, content);
  const date = new Date(mtimeMs);
  await utimes(path, date, date);
}

describe("storage helper script", () => {
  it("measures paths recursively without following symlink directories", async () => {
    const host = await tempDirectory();
    const app = join(host, "src", "data", "app");
    const outside = join(host, "outside");
    await mkdir(join(app, "nested"), { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(join(app, "a.txt"), "hello");
    await writeFile(join(app, "nested", "b.txt"), "world!");
    await writeFile(join(outside, "huge.bin"), Buffer.alloc(50_000));
    await symlink(outside, join(app, "linked-dir"));
    const mtime = new Date("2026-01-02T03:04:05.000Z");
    await utimes(app, mtime, mtime);

    const output = await runScript(host, "usage", {
      paths: ["/src/data/app", "/src/data/missing"],
    });

    expect(output.mode).toBe("usage");
    expect(output.paths).toHaveLength(2);
    const [present, missing] = output.paths;
    expect(present).toMatchObject({
      path: "/src/data/app",
      exists: true,
      files: 3,
      directories: 2,
    });
    expect(present.bytes).toBe(5 + 6 + Buffer.byteLength(outside));
    expect(present.bytes).toBeLessThan(50_000);
    expect(present.modifiedAt).toBe(mtime.toISOString());
    expect(missing).toEqual({
      path: "/src/data/missing",
      exists: false,
      bytes: 0,
      files: 0,
      directories: 0,
      modifiedAt: null,
    });
  });

  it("prunes newest-first with keepNewest and maxAgeDays, dry run and actual", async () => {
    const host = await tempDirectory();
    const app = join(host, "src", "data", "app");
    await mkdir(app, { recursive: true });
    await writeWithMtime(join(app, "old-a"), "aaaa", NOW_MS - 10 * DAY_MS);
    await writeWithMtime(join(app, "old-b"), "bbbbbb", NOW_MS - 10 * DAY_MS);
    await writeWithMtime(join(app, "mid"), "cc", NOW_MS - 3 * DAY_MS);
    await writeWithMtime(join(app, "newest"), "d", NOW_MS - 60_000);

    const dry = await runScript(host, "prune", {
      path: "/src/data/app",
      maxAgeDays: 7,
      keepNewest: 1,
      dryRun: true,
      nowMs: NOW_MS,
    });
    expect(dry).toEqual({
      mode: "prune",
      removedCount: 2,
      keptCount: 2,
      reclaimedBytes: 10,
      removed: [
        {
          name: "old-a",
          path: "/src/data/app/old-a",
          bytes: 4,
          modifiedAt: new Date(NOW_MS - 10 * DAY_MS).toISOString(),
        },
        {
          name: "old-b",
          path: "/src/data/app/old-b",
          bytes: 6,
          modifiedAt: new Date(NOW_MS - 10 * DAY_MS).toISOString(),
        },
      ],
      truncated: false,
    });
    await expect(stat(join(app, "old-a"))).resolves.toBeDefined();

    const actual = await runScript(host, "prune", {
      path: "/src/data/app",
      maxAgeDays: 7,
      keepNewest: 1,
      dryRun: false,
      nowMs: NOW_MS,
    });
    expect(actual.removedCount).toBe(2);
    expect(actual.keptCount).toBe(2);
    await expect(stat(join(app, "old-a"))).rejects.toThrow();
    await expect(stat(join(app, "old-b"))).rejects.toThrow();
    await expect(stat(join(app, "mid"))).resolves.toBeDefined();
    await expect(stat(join(app, "newest"))).resolves.toBeDefined();
  });

  it("always keeps the newest keepNewest entries even when they exceed maxAgeDays", async () => {
    const host = await tempDirectory();
    const app = join(host, "src", "data", "app");
    await mkdir(app, { recursive: true });
    await writeWithMtime(join(app, "oldest"), "1", NOW_MS - 20 * DAY_MS);
    await writeWithMtime(join(app, "kept-old"), "2", NOW_MS - 10 * DAY_MS);
    await writeWithMtime(join(app, "newest"), "3", NOW_MS - DAY_MS);

    const result = await runScript(host, "prune", {
      path: "/src/data/app",
      maxAgeDays: 7,
      keepNewest: 2,
      dryRun: false,
      nowMs: NOW_MS,
    });
    expect(result.removedCount).toBe(1);
    expect(result.keptCount).toBe(2);
    expect(result.removed.map((entry: { name: string }) => entry.name)).toEqual(["oldest"]);
    await expect(stat(join(app, "kept-old"))).resolves.toBeDefined();
    await expect(stat(join(app, "oldest"))).rejects.toThrow();
  });

  it("deletes all entries beyond keepNewest when maxAgeDays is omitted", async () => {
    const host = await tempDirectory();
    const app = join(host, "src", "data", "app");
    await mkdir(app, { recursive: true });
    await writeWithMtime(join(app, "a"), "1", NOW_MS - 2 * DAY_MS);
    await writeWithMtime(join(app, "b"), "22", NOW_MS - DAY_MS);
    await writeWithMtime(join(app, "c"), "333", NOW_MS - 1000);

    const result = await runScript(host, "prune", {
      path: "/src/data/app",
      keepNewest: 1,
      dryRun: false,
      nowMs: NOW_MS,
    });
    expect(result.removedCount).toBe(2);
    expect(result.removed.map((entry: { name: string }) => entry.name)).toEqual(["b", "a"]);
    await expect(stat(join(app, "c"))).resolves.toBeDefined();
    await expect(stat(join(app, "b"))).rejects.toThrow();
  });

  it("returns an empty result for a missing prune path", async () => {
    const host = await tempDirectory();
    await expect(
      runScript(host, "prune", {
        path: "/src/data/missing",
        keepNewest: 0,
        dryRun: false,
        nowMs: NOW_MS,
      }),
    ).resolves.toEqual({
      mode: "prune",
      removedCount: 0,
      keptCount: 0,
      reclaimedBytes: 0,
      removed: [],
      truncated: false,
    });
  });

  it("caps reported removed entries at 100 and marks the result truncated", async () => {
    const host = await tempDirectory();
    const app = join(host, "src", "data", "app");
    await mkdir(app, { recursive: true });
    const mtime = NOW_MS - 10 * DAY_MS;
    await Promise.all(
      Array.from({ length: 105 }, (_, index) =>
        writeWithMtime(join(app, `entry-${String(index).padStart(3, "0")}`), "x", mtime),
      ),
    );

    const result = await runScript(host, "prune", {
      path: "/src/data/app",
      keepNewest: 0,
      dryRun: true,
      nowMs: NOW_MS,
    });
    expect(result.removedCount).toBe(105);
    expect(result.keptCount).toBe(0);
    expect(result.removed).toHaveLength(100);
    expect(result.truncated).toBe(true);
  });
  it("inspects volume entries recursively without following symlinks", async () => {
    const host = await tempDirectory();
    const volume = join(host, "volume");
    const outside = join(host, "outside");
    await mkdir(join(volume, "nested"), { recursive: true });
    await mkdir(join(volume, "empty"), { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(join(volume, "a.txt"), "hello");
    await writeFile(join(volume, "nested", "b.txt"), "world!");
    await writeFile(join(outside, "huge.bin"), Buffer.alloc(50_000));
    await symlink(outside, join(volume, "link"));
    const mtime = new Date("2026-01-02T03:04:05.000Z");
    await utimes(join(volume, "a.txt"), mtime, mtime);

    const output = await runScript(volume, "volume-inspect", {});
    expect(output.mode).toBe("volume-inspect");
    expect(output.truncated).toBe(false);
    expect(output.entries.map((entry: { name: string }) => entry.name)).toEqual([
      "a.txt",
      "empty",
      "link",
      "nested",
    ]);
    expect(output.entries).toEqual([
      {
        name: "a.txt",
        type: "file",
        bytes: 5,
        modifiedAt: mtime.toISOString(),
      },
      {
        name: "empty",
        type: "directory",
        bytes: 0,
        modifiedAt: expect.any(String),
      },
      {
        name: "link",
        type: "symlink",
        bytes: Buffer.byteLength(outside),
        modifiedAt: expect.any(String),
      },
      {
        name: "nested",
        type: "directory",
        bytes: 6,
        modifiedAt: expect.any(String),
      },
    ]);
    expect(output.totalBytes).toBe(5 + Buffer.byteLength(outside) + 6);
    expect(output.totalBytes).toBeLessThan(50_000);
  });

  it("reports an empty volume without entries", async () => {
    const host = await tempDirectory();
    const volume = join(host, "volume");
    await mkdir(volume, { recursive: true });
    await expect(runScript(volume, "volume-inspect", {})).resolves.toEqual({
      mode: "volume-inspect",
      totalBytes: 0,
      entries: [],
      truncated: false,
    });
  });

  it("caps top-level entries, scanned entries and recursion depth", async () => {
    const host = await tempDirectory();
    const volume = join(host, "volume");
    await mkdir(join(volume, "many"), { recursive: true });
    for (const name of ["a", "b", "c", "d"]) {
      await writeFile(join(volume, name), "x");
    }
    for (const name of ["one", "two", "three", "four"]) {
      await writeFile(join(volume, "many", name), "y");
    }
    await mkdir(join(volume, "deep", "one", "two", "three"), { recursive: true });
    await writeFile(join(volume, "deep", "one", "two", "three", "leaf"), "zz");

    const topCapped = await runScript(volume, "volume-inspect", { maxEntries: 2 });
    expect(topCapped.entries.map((entry: { name: string }) => entry.name)).toEqual(["a", "b"]);
    expect(topCapped.totalBytes).toBe(2);
    expect(topCapped.truncated).toBe(true);

    const scanCapped = await runScript(volume, "volume-inspect", {
      maxEntries: 10,
      maxScanEntries: 5,
    });
    const many = scanCapped.entries.find((entry: { name: string }) => entry.name === "many");
    expect(many.bytes).toBe(1);
    expect(scanCapped.truncated).toBe(true);

    const depthCapped = await runScript(volume, "volume-inspect", {
      maxEntries: 10,
      maxDepth: 1,
    });
    const deep = depthCapped.entries.find((entry: { name: string }) => entry.name === "deep");
    expect(deep.type).toBe("directory");
    expect(depthCapped.truncated).toBe(true);
  });
});

function frame(text: string, type: 1 | 2 = 1): Buffer {
  const payload = Buffer.from(text, "utf8");
  const header = Buffer.alloc(8);
  header[0] = type;
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

function fakeDocker(options: { output?: string; exitCode?: number; neverWait?: boolean }) {
  const creates: Docker.ContainerCreateOptions[] = [];
  const removed: unknown[] = [];
  let killed = 0;
  let containerOptions: Docker.ContainerCreateOptions | undefined;
  const docker = {
    createContainer: async (createOptions: Docker.ContainerCreateOptions) => {
      containerOptions = createOptions;
      creates.push(createOptions);
      return {
        attach: async () => Readable.from([frame(options.output ?? "", 1)]),
        start: async () => undefined,
        wait: async () => {
          if (options.neverWait === true) return await new Promise<never>(() => undefined);
          return { StatusCode: options.exitCode ?? 0 };
        },
        kill: async () => {
          killed += 1;
          return {};
        },
        remove: async (removeOptions: unknown) => {
          removed.push(removeOptions);
          return {};
        },
      };
    },
  } as unknown as Docker;
  return {
    docker,
    creates,
    removed,
    get containerOptions() {
      return containerOptions;
    },
    get killed() {
      return killed;
    },
  };
}

describe("createDockerStorageHelper", () => {
  it("runs a read-only host usage helper and removes its container", async () => {
    const usage = {
      path: "/src/data/app",
      exists: true,
      bytes: 12,
      files: 1,
      directories: 1,
      modifiedAt: "2026-01-02T03:04:05.000Z",
    };
    const output = `${STORAGE_HELPER_RESULT_MARKER}${JSON.stringify({
      mode: "usage",
      paths: [usage],
    })}\n`;
    const fake = fakeDocker({ output });
    const helper = createDockerStorageHelper(fake.docker, {
      runnerImage: "deployer-runner-base:test",
      loggingDefaults: { maxSizeBytes: 2048, maxFiles: 2 },
    });

    await expect(helper.usage(["/src/data/app"])).resolves.toEqual([usage]);

    const create = fake.containerOptions;
    expect(create?.name).toMatch(new RegExp(`^${STORAGE_HELPER_CONTAINER_PREFIX}`));
    expect(create?.Image).toBe("deployer-runner-base:test");
    expect(create?.User).toBe("0:0");
    expect(create?.Tty).toBe(false);
    expect(create?.Cmd?.[0]).toBe("node");
    expect(create?.Cmd?.[1]).toBe("-e");
    expect(create?.Cmd?.[3]).toBe("/host");
    expect(create?.Cmd?.[4]).toBe("usage");
    expect(JSON.parse(create?.Cmd?.[5] ?? "{}")).toEqual({ paths: ["/src/data/app"] });
    expect(create?.HostConfig).toMatchObject({
      NetworkMode: "none",
      Binds: ["/:/host:ro"],
      LogConfig: {
        Type: "json-file",
        Config: { "max-size": "2048", "max-file": "2" },
      },
    });
    expect(fake.removed).toEqual([{ force: true }]);
  });

  it("runs a read-write prune helper and parses its result", async () => {
    const prune = {
      mode: "prune",
      removedCount: 1,
      keptCount: 2,
      reclaimedBytes: 4,
      removed: [
        {
          name: "old",
          path: "/src/data/app/old",
          bytes: 4,
          modifiedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      truncated: false,
    };
    const fake = fakeDocker({
      output: `${STORAGE_HELPER_RESULT_MARKER}${JSON.stringify(prune)}\n`,
    });
    const helper = createDockerStorageHelper(fake.docker, {
      runnerImage: "deployer-runner-base:test",
    });

    await expect(
      helper.prune({
        path: "/src/data/app",
        keepNewest: 2,
        dryRun: true,
        nowMs: NOW_MS,
      }),
    ).resolves.toEqual({
      removedCount: 1,
      keptCount: 2,
      reclaimedBytes: 4,
      removed: prune.removed,
      truncated: false,
    });
    expect(fake.containerOptions?.HostConfig?.Binds).toEqual(["/:/host:rw"]);
    expect(JSON.parse(fake.containerOptions?.Cmd?.[5] ?? "{}")).toEqual({
      path: "/src/data/app",
      dryRun: true,
      nowMs: NOW_MS,
      keepNewest: 2,
    });
    expect(fake.removed).toEqual([{ force: true }]);
  });

  it("inspects a volume with a read-only named mount and removes its container", async () => {
    const inspection = {
      mode: "volume-inspect",
      totalBytes: 10,
      entries: [
        {
          name: "data",
          type: "directory",
          bytes: 10,
          modifiedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      truncated: false,
    };
    const fake = fakeDocker({
      output: `${STORAGE_HELPER_RESULT_MARKER}${JSON.stringify(inspection)}\n`,
    });
    const helper = createDockerStorageHelper(fake.docker, {
      runnerImage: "deployer-runner-base:test",
    });

    await expect(helper.inspectVolume("pgdata")).resolves.toEqual({
      totalBytes: 10,
      entries: inspection.entries,
      truncated: false,
    });
    const create = fake.containerOptions;
    expect(create?.Cmd?.[3]).toBe("/volume");
    expect(create?.Cmd?.[4]).toBe("volume-inspect");
    expect(JSON.parse(create?.Cmd?.[5] ?? "{}")).toEqual({
      maxEntries: MAX_VOLUME_INSPECT_ENTRIES,
      maxScanEntries: MAX_VOLUME_INSPECT_SCAN_ENTRIES,
      maxDepth: MAX_VOLUME_INSPECT_DEPTH,
    });
    expect(create?.HostConfig).toMatchObject({
      NetworkMode: "none",
      Binds: ["pgdata:/volume:ro"],
    });
    expect(fake.removed).toEqual([{ force: true }]);

    await expect(helper.inspectVolume("../escape")).rejects.toThrow(/volume name/);
    expect(fake.creates).toHaveLength(1);
  });

  it("surfaces helper failures and still removes the container", async () => {
    const fake = fakeDocker({
      exitCode: 1,
      output: `${STORAGE_HELPER_RESULT_MARKER}ignored\nstorage helper error: boom\n`,
    });
    const helper = createDockerStorageHelper(fake.docker, {
      runnerImage: "deployer-runner-base:test",
    });

    await expect(helper.usage(["/src/data/app"])).rejects.toThrow(
      /storage helper exited with code 1[\s\S]*boom/,
    );
    expect(fake.removed).toEqual([{ force: true }]);
  });

  it("times out, kills and removes the helper container", async () => {
    const fake = fakeDocker({ neverWait: true });
    const helper = createDockerStorageHelper(fake.docker, {
      runnerImage: "deployer-runner-base:test",
      timeoutMs: 20,
    });

    await expect(helper.usage(["/src/data/app"])).rejects.toThrow(/timed out after 20ms/);
    expect(fake.killed).toBe(1);
    expect(fake.removed).toEqual([{ force: true }]);
  });
});
