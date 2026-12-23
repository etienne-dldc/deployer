import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { UPDATE_STATE_FILENAME, UpdateStore } from "./store.ts";

let directory: string;
let store: UpdateStore;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "deployer-update-store-"));
  store = new UpdateStore(directory);
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe("UpdateStore", () => {
  it("starts idle and persists an in-progress update across instances", async () => {
    await expect(store.read()).resolves.toEqual({
      status: "idle",
      updateId: null,
      fromVersion: null,
      toVersion: null,
      startedAt: null,
      finishedAt: null,
      error: null,
      rolledBack: null,
    });

    const begun = await store.begin({
      updateId: "update-1",
      fromVersion: "0.8.0",
      toVersion: "0.9.0",
      startedAt: "2026-02-01T00:00:00.000Z",
    });
    expect(begun).toMatchObject({
      status: "updating",
      updateId: "update-1",
      fromVersion: "0.8.0",
      toVersion: "0.9.0",
      startedAt: "2026-02-01T00:00:00.000Z",
      finishedAt: null,
      error: null,
      rolledBack: null,
    });

    const restarted = new UpdateStore(directory);
    await expect(restarted.read()).resolves.toEqual(begun);
    const raw = JSON.parse(await readFile(join(directory, UPDATE_STATE_FILENAME), "utf8")) as {
      version: number;
      status: string;
    };
    expect(raw).toMatchObject({ version: 1, status: "updating" });
  });

  it("records terminal success/failure and ignores stale attempts", async () => {
    await store.begin({
      updateId: "update-1",
      fromVersion: "0.8.0",
      toVersion: "0.9.0",
    });
    await expect(
      store.finish("update-1", {
        status: "succeeded",
        finishedAt: "2026-02-01T00:01:00.000Z",
      }),
    ).resolves.toMatchObject({
      status: "succeeded",
      finishedAt: "2026-02-01T00:01:00.000Z",
      error: null,
      rolledBack: null,
    });

    await expect(
      store.finish("update-1", {
        status: "failed",
        error: "late failure",
        rolledBack: true,
      }),
    ).resolves.toMatchObject({ status: "succeeded", error: null, rolledBack: null });

    await store.begin({
      updateId: "update-2",
      fromVersion: "0.8.0",
      toVersion: "0.9.0",
    });
    await expect(
      store.finish("update-1", { status: "failed", error: "wrong attempt" }),
    ).resolves.toMatchObject({ status: "updating", updateId: "update-2" });
    await expect(
      store.finish("update-2", {
        status: "failed",
        finishedAt: "2026-02-01T00:02:00.000Z",
        error: "unhealthy",
        rolledBack: true,
      }),
    ).resolves.toMatchObject({
      status: "failed",
      error: "unhealthy",
      rolledBack: true,
      finishedAt: "2026-02-01T00:02:00.000Z",
    });
  });

  it("rejects malformed persisted state", async () => {
    await writeFile(join(directory, UPDATE_STATE_FILENAME), "{");
    await expect(store.read()).rejects.toThrow(/not valid JSON/);

    await writeFile(
      join(directory, UPDATE_STATE_FILENAME),
      JSON.stringify({ version: 1, status: "exploded" }),
    );
    await expect(store.read()).rejects.toThrow(/invalid status/);
  });
});
