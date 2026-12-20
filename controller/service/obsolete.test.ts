import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ObsoleteStore, SERVICES_STATE_FILENAME, normalizeObsoleteNames } from "./obsolete.ts";

describe("normalizeObsoleteNames", () => {
  it("dedupes and sorts valid Docker service names", () => {
    expect(normalizeObsoleteNames(["z-site", "a-site", "z-site", "web_1.api"])).toEqual([
      "a-site",
      "web_1.api",
      "z-site",
    ]);
    expect(normalizeObsoleteNames([])).toEqual([]);
  });

  it("rejects non-arrays, non-strings, empty names and invalid Docker names", () => {
    expect(() => normalizeObsoleteNames("web")).toThrow(/array of strings/);
    expect(() => normalizeObsoleteNames([42])).toThrow(/non-empty strings/);
    expect(() => normalizeObsoleteNames([""])).toThrow(/non-empty strings/);
    expect(() => normalizeObsoleteNames(["   "])).toThrow(/non-empty strings/);
    expect(() => normalizeObsoleteNames(["bad name"])).toThrow(/invalid obsolete service name/);
    expect(() => normalizeObsoleteNames(["../escape"])).toThrow(/invalid obsolete service name/);
  });
});

describe("ObsoleteStore", () => {
  let rootDir: string;
  let store: ObsoleteStore;

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), "deployer-obsolete-"));
    store = new ObsoleteStore(rootDir);
  });

  afterEach(async () => {
    await rm(rootDir, { recursive: true, force: true });
  });

  it("treats a missing state file as the empty set without creating it", async () => {
    expect(store.path).toBe(join(rootDir, SERVICES_STATE_FILENAME));
    await expect(store.read()).resolves.toEqual([]);
    await expect(stat(store.path)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("persists a sorted unique set atomically and reads it back", async () => {
    await expect(store.replace(["old-site", "dozzle", "old-site"])).resolves.toEqual([
      "dozzle",
      "old-site",
    ]);
    await expect(store.read()).resolves.toEqual(["dozzle", "old-site"]);

    const raw = await readFile(store.path, "utf8");
    expect(JSON.parse(raw)).toEqual({ obsolete: ["dozzle", "old-site"] });
    const entries = await readdir(rootDir);
    expect(entries.filter((name) => name.endsWith(".tmp"))).toEqual([]);
    expect((await stat(store.path)).mode & 0o777).toBe(0o600);
    // The state file lives at the root, not inside services/<name>/.
    await expect(stat(join(rootDir, "services"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("normalizes names and sorts a hand-written state file on read", async () => {
    await writeFile(
      store.path,
      JSON.stringify({ obsolete: ["z-site", "a-site", "z-site"] }),
      "utf8",
    );
    await expect(store.read()).resolves.toEqual(["a-site", "z-site"]);
    await expect(readFile(store.path, "utf8")).resolves.toContain('["z-site","a-site","z-site"]');
  });

  it("serializes concurrent replacements", async () => {
    await Promise.all([store.replace(["first"]), store.replace(["second", "third"])]);
    await expect(store.read()).resolves.toEqual(["second", "third"]);
    expect((await readdir(rootDir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("removes a name from the persisted set", async () => {
    await store.replace(["caddy", "old-site"]);
    await expect(store.remove("old-site")).resolves.toEqual(["caddy"]);
    await expect(store.read()).resolves.toEqual(["caddy"]);
    await expect(store.remove("missing")).resolves.toEqual(["caddy"]);
    await expect(store.read()).resolves.toEqual(["caddy"]);
  });

  it("rejects invalid state files on read", async () => {
    await writeFile(store.path, "not json", "utf8");
    await expect(store.read()).rejects.toThrow(/not valid JSON/);

    await writeFile(store.path, "[]", "utf8");
    await expect(store.read()).rejects.toThrow(/obsolete/);

    await writeFile(store.path, JSON.stringify({ obsolete: "web" }), "utf8");
    await expect(store.read()).rejects.toThrow(/obsolete/);

    await writeFile(store.path, JSON.stringify({ obsolete: [""] }), "utf8");
    await expect(store.read()).rejects.toThrow(/invalid obsolete set/);
  });

  it("validates replacement names before writing anything", async () => {
    await store.replace(["previous"]);
    await expect(store.replace(["good", "bad name"])).rejects.toThrow(
      /invalid obsolete service name/,
    );
    await expect(store.read()).resolves.toEqual(["previous"]);
  });

  it("stages pending sets in memory and only persists on commit", async () => {
    await store.replace(["previous"]);

    store.setPending("run-1", ["first"]);
    store.setPending("run-1", ["last", "last"]);
    expect(store.pending("run-1")).toEqual(["last"]);
    await expect(store.read()).resolves.toEqual(["previous"]);

    await expect(store.commitPending("run-1")).resolves.toBe(true);
    await expect(store.read()).resolves.toEqual(["last"]);
    expect(store.pending("run-1")).toBeUndefined();
  });

  it("leaves the persisted set untouched when a run never calls setObsolete", async () => {
    await store.replace(["previous"]);
    await expect(store.commitPending("run-without-call")).resolves.toBe(false);
    await expect(store.read()).resolves.toEqual(["previous"]);
  });

  it("commits an explicit empty set", async () => {
    await store.replace(["previous"]);
    store.setPending("run-1", []);
    await expect(store.commitPending("run-1")).resolves.toBe(true);
    await expect(store.read()).resolves.toEqual([]);
  });

  it("discards pending sets without persisting them", async () => {
    await store.replace(["previous"]);
    store.setPending("run-1", ["failed-run-mark"]);
    store.discardPending("run-1");
    expect(store.pending("run-1")).toBeUndefined();
    await expect(store.commitPending("run-1")).resolves.toBe(false);
    await expect(store.read()).resolves.toEqual(["previous"]);
  });

  it("rejects invalid pending names and run ids", () => {
    expect(() => store.setPending("", ["web"])).toThrow(/run id/);
    expect(() => store.setPending("run-1", "web" as unknown as string[])).toThrow(/array/);
    expect(() => store.setPending("run-1", [""])).toThrow(/non-empty/);
    expect(() => store.setPending("run-1", ["bad name"])).toThrow(/invalid obsolete/);
    expect(store.pending("run-1")).toBeUndefined();
  });
});
