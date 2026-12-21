import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BACKUPS_STATE_FILENAME,
  BackupValidationError,
  BackupStore,
  normalizeBackupSnapshotInput,
} from "./store.ts";

let rootDir: string;
let store: BackupStore;

beforeEach(async () => {
  rootDir = await mkdtemp(join(tmpdir(), "deployer-backups-"));
  store = new BackupStore(rootDir);
});

afterEach(async () => {
  await rm(rootDir, { recursive: true, force: true });
});

describe("normalizeBackupSnapshotInput", () => {
  it("normalizes timestamps, trims text and sorts metadata", () => {
    expect(
      normalizeBackupSnapshotInput(
        {
          at: "2026-02-01T12:00:00+02:00",
          label: "  nightly  ",
          reference: " s3://bucket/key ",
          metadata: [
            { name: "z", value: "last" },
            { name: "a", value: "first" },
          ],
        },
        { recordedByRunId: "run-1" },
      ),
    ).toEqual({
      at: "2026-02-01T10:00:00.000Z",
      label: "nightly",
      reference: "s3://bucket/key",
      metadata: [
        { name: "a", value: "first" },
        { name: "z", value: "last" },
      ],
      recordedByRunId: "run-1",
    });

    expect(normalizeBackupSnapshotInput({}, { now: "2026-02-02T00:00:00.000Z" })).toEqual({
      at: "2026-02-02T00:00:00.000Z",
      metadata: [],
    });
  });

  it("rejects invalid objects, fields, timestamps, metadata and text", () => {
    expect(() => normalizeBackupSnapshotInput(null)).toThrow(BackupValidationError);
    expect(() => normalizeBackupSnapshotInput([])).toThrow(/JSON object/);
    expect(() => normalizeBackupSnapshotInput({ extra: true })).toThrow(/unknown field/);
    expect(() => normalizeBackupSnapshotInput({ recordedByRunId: "run-1" })).toThrow(
      /unknown field/,
    );
    expect(() => normalizeBackupSnapshotInput({ at: "not-a-date" })).toThrow(/ISO-8601/);
    expect(() => normalizeBackupSnapshotInput({ at: "" })).toThrow(/ISO-8601/);
    expect(() => normalizeBackupSnapshotInput({ label: "" })).toThrow(/non-empty/);
    expect(() => normalizeBackupSnapshotInput({ label: 42 })).toThrow(/string/);
    expect(() => normalizeBackupSnapshotInput({ reference: "x".repeat(501) })).toThrow(
      /at most 500/,
    );
    expect(() => normalizeBackupSnapshotInput({ label: "bad\u0000label" })).toThrow(
      /control characters/,
    );
    expect(() => normalizeBackupSnapshotInput({ metadata: "nope" })).toThrow(/array/);
    expect(() => normalizeBackupSnapshotInput({ metadata: [{ name: "", value: "x" }] })).toThrow(
      /name/,
    );
    expect(() => normalizeBackupSnapshotInput({ metadata: [{ name: "a", value: 1 }] })).toThrow(
      /value must be a string/,
    );
    expect(() =>
      normalizeBackupSnapshotInput({
        metadata: [
          { name: "a", value: "1" },
          { name: "a", value: "2" },
        ],
      }),
    ).toThrow(/duplicate/);
    expect(() =>
      normalizeBackupSnapshotInput({
        metadata: Array.from({ length: 51 }, (_, index) => ({
          name: `k${String(index)}`,
          value: "v",
        })),
      }),
    ).toThrow(/at most 50/);
  });
});

describe("BackupStore", () => {
  it("treats a missing state file as empty without creating it", async () => {
    expect(store.path).toBe(join(rootDir, BACKUPS_STATE_FILENAME));
    await expect(store.list()).resolves.toEqual([]);
    await expect(store.get("postgres")).resolves.toBeNull();
    await expect(stat(store.path)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("persists backup and restore metadata atomically and reloads it", async () => {
    const backup = await store.recordBackup(
      "postgres",
      {
        at: "2026-02-01T00:00:00Z",
        label: "nightly",
        reference: "backup-1",
        metadata: [{ name: "tool", value: "pg_dump" }],
      },
      { recordedByRunId: "run-1" },
    );
    expect(backup).toEqual({
      service: "postgres",
      lastBackup: {
        at: "2026-02-01T00:00:00.000Z",
        label: "nightly",
        reference: "backup-1",
        metadata: [{ name: "tool", value: "pg_dump" }],
        recordedByRunId: "run-1",
      },
      lastRestore: null,
    });

    const restored = await store.recordRestore("postgres", {
      at: "2026-02-02T00:00:00Z",
      label: "restore test",
    });
    expect(restored.lastBackup).toEqual(backup.lastBackup);
    expect(restored.lastRestore).toEqual({
      at: "2026-02-02T00:00:00.000Z",
      label: "restore test",
      metadata: [],
    });

    const second = await store.recordBackup("api", {
      at: "2026-02-03T00:00:00Z",
    });
    expect(second.lastRestore).toBeNull();

    await expect(store.list()).resolves.toEqual([second, restored]);
    await expect(store.get("postgres")).resolves.toEqual(restored);
    await expect(store.get("missing")).resolves.toBeNull();

    const fresh = new BackupStore(rootDir);
    await expect(fresh.list()).resolves.toEqual([second, restored]);

    const raw = JSON.parse(await readFile(store.path, "utf8")) as {
      version: number;
      services: Record<string, unknown>;
    };
    expect(raw.version).toBe(1);
    expect(Object.keys(raw.services)).toEqual(["api", "postgres"]);
    expect((await stat(store.path)).mode & 0o777).toBe(0o600);
    expect((await readdir(rootDir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("serializes concurrent writes without losing services", async () => {
    await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        store.recordBackup(`svc-${String(index)}`, { at: "2026-02-01T00:00:00Z" }),
      ),
    );
    const listed = await store.list();
    expect(listed.map((state) => state.service)).toEqual(
      Array.from({ length: 10 }, (_, index) => `svc-${String(index)}`),
    );
    expect((await readdir(rootDir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("validates service names and snapshots before writing", async () => {
    await store.recordBackup("previous", { at: "2026-02-01T00:00:00Z" });
    for (const invalid of ["", "   ", "bad name", "../escape", 42]) {
      await expect(
        store.recordBackup(invalid as string, { at: "2026-02-02T00:00:00Z" }),
      ).rejects.toThrow(BackupValidationError);
      await expect(store.get(invalid as string)).rejects.toThrow(BackupValidationError);
    }
    await expect(store.recordRestore("previous", { at: "not-a-date" })).rejects.toThrow(/ISO-8601/);
    await expect(store.list()).resolves.toEqual([
      {
        service: "previous",
        lastBackup: {
          at: "2026-02-01T00:00:00.000Z",
          metadata: [],
        },
        lastRestore: null,
      },
    ]);
  });

  it("rejects corrupt or unsupported persisted state", async () => {
    await writeFile(store.path, "not json", "utf8");
    await expect(store.list()).rejects.toThrow(/not valid JSON/);

    await writeFile(store.path, "[]", "utf8");
    await expect(store.list()).rejects.toThrow(/JSON object/);

    await writeFile(store.path, JSON.stringify({ version: 2, services: {} }), "utf8");
    await expect(store.list()).rejects.toThrow(/unsupported version/);

    await writeFile(
      store.path,
      JSON.stringify({
        version: 1,
        services: {
          postgres: { lastBackup: { at: "bad" }, lastRestore: null },
        },
      }),
      "utf8",
    );
    await expect(store.list()).rejects.toThrow(/lastBackup is invalid/);

    await writeFile(
      store.path,
      JSON.stringify({
        version: 1,
        services: { "bad name": { lastBackup: null, lastRestore: null } },
      }),
      "utf8",
    );
    await expect(store.list()).rejects.toThrow(/invalid backup state/);
  });
});
