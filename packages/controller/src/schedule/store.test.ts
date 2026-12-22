import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  SCHEDULE_STATE_FILENAME,
  ScheduleStore,
  ScheduleValidationError,
  normalizeNextRunInput,
} from "./store.ts";

let rootDir: string;
let store: ScheduleStore;

beforeEach(async () => {
  rootDir = await mkdtemp(join(tmpdir(), "deployer-schedule-"));
  store = new ScheduleStore(rootDir);
});

afterEach(async () => {
  await rm(rootDir, { recursive: true, force: true });
});

describe("normalizeNextRunInput", () => {
  it("normalizes timestamps and trims the reason", () => {
    expect(
      normalizeNextRunInput(
        { at: "2026-03-01T02:00:00+02:00", reason: "  nightly  " },
        { declaredByRunId: "run-1", declaredAt: "2026-02-01T00:00:00.000Z" },
      ),
    ).toEqual({
      at: "2026-03-01T00:00:00.000Z",
      reason: "nightly",
      declaredByRunId: "run-1",
      declaredAt: "2026-02-01T00:00:00.000Z",
    });
  });

  it("rejects missing/invalid timestamps, reasons and unknown fields", () => {
    expect(() => normalizeNextRunInput(null)).toThrow(ScheduleValidationError);
    expect(() => normalizeNextRunInput({})).toThrow(/ISO-8601/);
    expect(() => normalizeNextRunInput({ at: "soon" })).toThrow(/ISO-8601/);
    expect(() => normalizeNextRunInput({ at: "2026-03-01T00:00:00Z", reason: "" })).toThrow(
      /non-empty/,
    );
    expect(() => normalizeNextRunInput({ at: "2026-03-01T00:00:00Z", reason: 42 })).toThrow(
      /string/,
    );
    expect(() => normalizeNextRunInput({ at: "2026-03-01T00:00:00Z", extra: true })).toThrow(
      /unknown field/,
    );
  });
});

describe("ScheduleStore", () => {
  it("treats a missing state file as no scheduled run without creating it", async () => {
    expect(store.path).toBe(join(rootDir, SCHEDULE_STATE_FILENAME));
    await expect(store.current()).resolves.toBeNull();
    await expect(stat(store.path)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("stages declarations per run and only persists on commit", async () => {
    await expect(store.commitPending("never-called")).resolves.toBeUndefined();

    store.setPending("run-1", { at: "2026-03-01T00:00:00Z", reason: "nightly" });
    store.setPending("run-1", { at: "2026-03-02T00:00:00Z", reason: "last wins" });
    expect(store.pending("run-1")).toMatchObject({
      at: "2026-03-02T00:00:00.000Z",
      reason: "last wins",
      declaredByRunId: "run-1",
    });
    await expect(store.current()).resolves.toBeNull();

    const committed = await store.commitPending("run-1");
    expect(committed).toMatchObject({
      at: "2026-03-02T00:00:00.000Z",
      reason: "last wins",
      declaredByRunId: "run-1",
    });
    expect(committed?.declaredAt).toEqual(expect.any(String));
    await expect(store.current()).resolves.toEqual(committed);
    expect(store.pending("run-1")).toBeUndefined();

    const fresh = new ScheduleStore(rootDir);
    await expect(fresh.current()).resolves.toEqual(committed);
    const raw = JSON.parse(await readFile(store.path, "utf8")) as {
      version: number;
      nextRun: unknown;
    };
    expect(raw).toEqual({ version: 1, nextRun: committed });
    expect((await stat(store.path)).mode & 0o777).toBe(0o600);
    expect((await readdir(rootDir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("commits an explicit clear, keeps previous schedule when never called, and discards pending", async () => {
    store.setPending("seed", { at: "2026-03-01T00:00:00Z" });
    await store.commitPending("seed");

    await expect(store.commitPending("silent-run")).resolves.toBeUndefined();
    await expect(store.current()).resolves.toMatchObject({ at: "2026-03-01T00:00:00.000Z" });

    store.setPending("failed-run", { at: "2026-04-01T00:00:00Z" });
    store.discardPending("failed-run");
    expect(store.pending("failed-run")).toBeUndefined();
    await expect(store.commitPending("failed-run")).resolves.toBeUndefined();
    await expect(store.current()).resolves.toMatchObject({ at: "2026-03-01T00:00:00.000Z" });

    store.setPending("clear-run", null);
    expect(store.pending("clear-run")).toBeNull();
    await expect(store.commitPending("clear-run")).resolves.toBeNull();
    await expect(store.current()).resolves.toBeNull();
  });

  it("atomically claims a due run and leaves future or missing schedules untouched", async () => {
    await expect(store.claimDue(new Date("2026-03-01T00:00:00Z"))).resolves.toBeNull();
    await expect(stat(store.path)).rejects.toMatchObject({ code: "ENOENT" });

    store.setPending("seed", { at: "2026-03-02T00:00:00Z", reason: "nightly" });
    await store.commitPending("seed");

    await expect(store.claimDue(new Date("2026-03-01T23:59:59.999Z"))).resolves.toBeNull();
    await expect(store.current()).resolves.toMatchObject({ at: "2026-03-02T00:00:00.000Z" });

    const claimed = await store.claimDue(new Date("2026-03-02T00:00:00Z"));
    expect(claimed).toMatchObject({
      at: "2026-03-02T00:00:00.000Z",
      reason: "nightly",
      declaredByRunId: "seed",
    });
    await expect(store.current()).resolves.toBeNull();
    await expect(store.claimDue(new Date("2026-03-02T00:00:00Z"))).resolves.toBeNull();
  });

  it("lets only one concurrent claim win a due schedule", async () => {
    store.setPending("seed", { at: "2026-03-02T00:00:00Z" });
    await store.commitPending("seed");

    const results = await Promise.all([
      store.claimDue(new Date("2026-03-02T00:00:00Z")),
      store.claimDue(new Date("2026-03-02T00:00:00Z")),
      store.claimDue(new Date("2026-03-02T00:00:00Z")),
    ]);
    expect(results.filter((result) => result !== null)).toHaveLength(1);
    expect(results[0]).toMatchObject({ at: "2026-03-02T00:00:00.000Z" });
    await expect(store.current()).resolves.toBeNull();
  });

  it("supports explicit operator clear and serializes concurrent writes", async () => {
    await Promise.all([
      (async () => {
        store.setPending("a", { at: "2026-03-01T00:00:00Z" });
        await store.commitPending("a");
      })(),
      (async () => {
        store.setPending("b", { at: "2026-03-02T00:00:00Z" });
        await store.commitPending("b");
      })(),
    ]);
    await expect(store.current()).resolves.not.toBeNull();
    await expect(store.clear()).resolves.toBeNull();
    await expect(store.current()).resolves.toBeNull();
    expect((await readdir(rootDir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("validates staged input and run ids", async () => {
    store.setPending("seed", { at: "2026-03-01T00:00:00Z" });
    await store.commitPending("seed");

    expect(() => store.setPending("", { at: "2026-03-02T00:00:00Z" })).toThrow(/run id/);
    expect(() => store.setPending("run-1", { at: "bad" })).toThrow(/ISO-8601/);
    expect(store.pending("run-1")).toBeUndefined();
    await expect(store.current()).resolves.toMatchObject({ at: "2026-03-01T00:00:00.000Z" });
  });

  it("rejects corrupt or unsupported persisted state", async () => {
    await writeFile(store.path, "not json", "utf8");
    await expect(store.current()).rejects.toThrow(/not valid JSON/);

    await writeFile(store.path, "[]", "utf8");
    await expect(store.current()).rejects.toThrow(/JSON object/);

    await writeFile(store.path, JSON.stringify({ version: 2, nextRun: null }), "utf8");
    await expect(store.current()).rejects.toThrow(/unsupported version/);

    await writeFile(store.path, JSON.stringify({ version: 1, nextRun: { at: "bad" } }), "utf8");
    await expect(store.current()).rejects.toThrow(/ISO-8601/);

    await writeFile(
      store.path,
      JSON.stringify({ version: 1, nextRun: { at: "2026-03-01T00:00:00Z", extra: true } }),
      "utf8",
    );
    await expect(store.current()).rejects.toThrow(/unknown field/);
  });
});
