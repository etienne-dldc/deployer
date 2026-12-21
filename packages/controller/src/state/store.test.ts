import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { STATE_FILENAME, StateStore, StateValidationError, type StateValue } from "./store.ts";

let rootDir: string;
let store: StateStore;

beforeEach(async () => {
  rootDir = await mkdtemp(join(tmpdir(), "deployer-generic-state-"));
  store = new StateStore(rootDir);
});

afterEach(async () => {
  await rm(rootDir, { recursive: true, force: true });
});

describe("StateStore", () => {
  it("treats a missing state file as empty without creating it", async () => {
    expect(store.path).toBe(join(rootDir, STATE_FILENAME));
    await expect(store.get("app", "settings")).resolves.toBeNull();
    await expect(store.list("app")).resolves.toEqual([]);
    await expect(store.delete("app", "settings")).resolves.toBe(false);
    await expect(stat(store.path)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("gets, sets, lists and deletes values while isolating namespaces", async () => {
    const appSettings: StateValue = {
      enabled: true,
      nested: { retries: 3, tags: ["a", "b"] },
      threshold: 1.5,
      label: null,
    };
    await store.set("app", "zeta", appSettings);
    await store.set("app", "alpha", "first");
    await store.set("app", "middle", [1, 2, 3]);
    await store.set("other", "alpha", { owner: "other" });

    await expect(store.get("app", "zeta")).resolves.toEqual(appSettings);
    await expect(store.get("app", "alpha")).resolves.toBe("first");
    await expect(store.get("other", "alpha")).resolves.toEqual({ owner: "other" });
    await expect(store.get("app", "missing")).resolves.toBeNull();
    await expect(store.list("app")).resolves.toEqual([
      { key: "alpha", value: "first" },
      { key: "middle", value: [1, 2, 3] },
      { key: "zeta", value: appSettings },
    ]);
    await expect(store.list("other")).resolves.toEqual([
      { key: "alpha", value: { owner: "other" } },
    ]);
    await expect(store.list("absent")).resolves.toEqual([]);

    await expect(store.delete("app", "alpha")).resolves.toBe(true);
    await expect(store.delete("app", "alpha")).resolves.toBe(false);
    await expect(store.get("app", "alpha")).resolves.toBeNull();
    await expect(store.get("other", "alpha")).resolves.toEqual({ owner: "other" });

    // Deleting the last key prunes the empty namespace.
    await expect(store.delete("app", "middle")).resolves.toBe(true);
    await expect(store.delete("app", "zeta")).resolves.toBe(true);
    await expect(store.list("app")).resolves.toEqual([]);
    expect(JSON.parse(await readFile(store.path, "utf8"))).toEqual({
      version: 1,
      namespaces: { other: { alpha: { owner: "other" } } },
    });
  });

  it("persists atomically and reloads through a fresh store", async () => {
    await store.set("app", "beta", { nested: [true, null] });
    await store.set("app", "alpha", 42);
    await store.set("second", "key", "value");

    const fresh = new StateStore(rootDir);
    await expect(fresh.get("app", "beta")).resolves.toEqual({ nested: [true, null] });
    await expect(fresh.list("app")).resolves.toEqual([
      { key: "alpha", value: 42 },
      { key: "beta", value: { nested: [true, null] } },
    ]);
    await expect(fresh.list("second")).resolves.toEqual([{ key: "key", value: "value" }]);

    const raw = JSON.parse(await readFile(store.path, "utf8")) as {
      version: number;
      namespaces: Record<string, Record<string, unknown>>;
    };
    expect(raw).toEqual({
      version: 1,
      namespaces: {
        app: { alpha: 42, beta: { nested: [true, null] } },
        second: { key: "value" },
      },
    });
    expect(Object.keys(raw.namespaces)).toEqual(["app", "second"]);
    expect(Object.keys(raw.namespaces.app ?? {})).toEqual(["alpha", "beta"]);
    expect((await stat(store.path)).mode & 0o777).toBe(0o600);
    expect((await readdir(rootDir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("serializes concurrent writes without losing keys", async () => {
    await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        store.set("concurrent", `key-${String(index)}`, index),
      ),
    );
    const listed = await store.list("concurrent");
    expect(listed.map((entry) => entry.key)).toEqual(
      Array.from({ length: 10 }, (_, index) => `key-${String(index)}`),
    );
    expect(listed.map((entry) => entry.value)).toEqual(
      Array.from({ length: 10 }, (_, index) => index),
    );
  });

  it("rejects reserved namespaces and unsafe or traversal identifiers", async () => {
    for (const namespace of ["backup", "backups", "schedule"]) {
      await expect(store.get(namespace, "key")).rejects.toThrow(/reserved/);
      await expect(store.list(namespace)).rejects.toThrow(/reserved/);
      await expect(store.set(namespace, "key", 1)).rejects.toThrow(/reserved/);
      await expect(store.delete(namespace, "key")).rejects.toThrow(/reserved/);
    }

    for (const invalid of [
      "",
      "   ",
      "../escape",
      "a/b",
      "a\\b",
      ".hidden",
      "bad name",
      "x".repeat(129),
    ]) {
      await expect(store.get(invalid, "key")).rejects.toThrow(StateValidationError);
      await expect(store.list(invalid)).rejects.toThrow(StateValidationError);
      await expect(store.set(invalid, "key", 1)).rejects.toThrow(StateValidationError);
      await expect(store.delete(invalid, "key")).rejects.toThrow(StateValidationError);

      await expect(store.get("app", invalid)).rejects.toThrow(StateValidationError);
      await expect(store.set("app", invalid, 1)).rejects.toThrow(StateValidationError);
      await expect(store.delete("app", invalid)).rejects.toThrow(StateValidationError);
    }
    await expect(stat(store.path)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects non-JSON values and detaches stored values from caller mutations", async () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const invalidValues: unknown[] = [
      undefined,
      () => undefined,
      Symbol("x"),
      1n,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      new Date(),
      { nested: undefined },
      [undefined],
      circular,
    ];
    for (const value of invalidValues) {
      await expect(store.set("app", "bad", value)).rejects.toThrow(StateValidationError);
    }
    await expect(stat(store.path)).rejects.toMatchObject({ code: "ENOENT" });

    const value = { count: 1 };
    await store.set("app", "mutable", value);
    value.count = 2;
    await expect(store.get("app", "mutable")).resolves.toEqual({ count: 1 });
  });

  it("rejects corrupt, reserved, traversal and unsupported persisted state", async () => {
    await writeFile(store.path, "not json", "utf8");
    await expect(store.list("app")).rejects.toThrow(/not valid JSON/);

    await writeFile(store.path, "[]", "utf8");
    await expect(store.list("app")).rejects.toThrow(/must be a JSON object/);

    await writeFile(store.path, JSON.stringify({ version: 2, namespaces: {} }), "utf8");
    await expect(store.list("app")).rejects.toThrow(/unsupported version/);

    await writeFile(
      store.path,
      JSON.stringify({ version: 1, namespaces: {}, extra: true }),
      "utf8",
    );
    await expect(store.list("app")).rejects.toThrow(/unknown field/);

    await writeFile(store.path, JSON.stringify({ version: 1, namespaces: [] }), "utf8");
    await expect(store.list("app")).rejects.toThrow(/namespaces must be a JSON object/);

    await writeFile(store.path, JSON.stringify({ version: 1, namespaces: { backup: {} } }), "utf8");
    await expect(store.list("app")).rejects.toThrow(/reserved/);

    await writeFile(
      store.path,
      JSON.stringify({ version: 1, namespaces: { "../escape": {} } }),
      "utf8",
    );
    await expect(store.list("app")).rejects.toThrow(/invalid state/);

    await writeFile(
      store.path,
      JSON.stringify({ version: 1, namespaces: { app: { "../escape": 1 } } }),
      "utf8",
    );
    await expect(store.list("app")).rejects.toThrow(/invalid state/);

    await writeFile(store.path, JSON.stringify({ version: 1, namespaces: { app: [] } }), "utf8");
    await expect(store.list("app")).rejects.toThrow(/must be a JSON object/);
  });
});
