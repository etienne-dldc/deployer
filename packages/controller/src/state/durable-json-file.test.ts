import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DurableJsonFile } from "./durable-json-file.ts";

class TestValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TestValidationError";
  }
}

interface CounterState {
  count: number;
}

let rootDir: string;
let file: DurableJsonFile<CounterState>;

beforeEach(async () => {
  rootDir = await mkdtemp(join(tmpdir(), "deployer-durable-json-"));
  file = new DurableJsonFile<CounterState>({
    directory: rootDir,
    filename: "counter.json",
    label: "counter state",
    version: 1,
    fields: ["count"],
    empty: () => ({ count: 0 }),
    createError: (message) => new TestValidationError(message),
    parse: (document, { path }) => {
      if (typeof document.count !== "number") {
        throw new TestValidationError(`counter state ${path} count must be a number`);
      }
      return { count: document.count };
    },
    serialize: (state) => ({ count: state.count }),
  });
});

afterEach(async () => {
  await rm(rootDir, { recursive: true, force: true });
});

describe("DurableJsonFile", () => {
  it("returns the empty value without creating a missing file", async () => {
    await expect(file.read()).resolves.toEqual({ count: 0 });
    await expect(stat(file.path)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("writes atomically with mode 0600 and reloads through a fresh instance", async () => {
    await file.write({ count: 2 });

    expect(JSON.parse(await readFile(file.path, "utf8"))).toEqual({ version: 1, count: 2 });
    expect((await stat(file.path)).mode & 0o777).toBe(0o600);
    expect((await readdir(rootDir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);

    const fresh = new DurableJsonFile<CounterState>({
      directory: rootDir,
      filename: "counter.json",
      label: "counter state",
      version: 1,
      fields: ["count"],
      empty: () => ({ count: 0 }),
      createError: (message) => new TestValidationError(message),
      parse: (document) => ({ count: document.count as number }),
      serialize: (state) => ({ count: state.count }),
    });
    await expect(fresh.read()).resolves.toEqual({ count: 2 });
  });

  it("serializes concurrent read-modify-write updates without lost writes", async () => {
    await Promise.all(
      Array.from({ length: 20 }, () => file.update((current) => ({ count: current.count + 1 }))),
    );

    await expect(file.read()).resolves.toEqual({ count: 20 });
    expect((await readdir(rootDir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("skips writing when an update returns the same reference", async () => {
    await file.update((current) => current);
    await expect(stat(file.path)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps the queue usable after an updater throws", async () => {
    await expect(
      file.update(() => {
        throw new Error("updater failed");
      }),
    ).rejects.toThrow("updater failed");
    await expect(file.update((current) => ({ count: current.count + 1 }))).resolves.toEqual({
      count: 1,
    });
  });

  it("rejects corrupt, unknown-field and unsupported-version documents", async () => {
    await writeFile(file.path, "not json", "utf8");
    await expect(file.read()).rejects.toThrow(/not valid JSON/);

    await writeFile(file.path, "[]", "utf8");
    await expect(file.read()).rejects.toThrow(/must be a JSON object/);

    await writeFile(file.path, JSON.stringify({ version: 1, count: 1, extra: true }), "utf8");
    await expect(file.read()).rejects.toThrow(/unknown field/);

    await writeFile(file.path, JSON.stringify({ version: 2, count: 1 }), "utf8");
    await expect(file.read()).rejects.toThrow(/unsupported version/);

    await writeFile(file.path, JSON.stringify({ version: 1, count: "bad" }), "utf8");
    await expect(file.read()).rejects.toThrow(TestValidationError);
  });
});
