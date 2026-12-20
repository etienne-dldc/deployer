import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ServiceFile } from "@dldc/deployer-sdk";
import {
  DEFAULT_SERVICE_FILE_MODE,
  MAX_SERVICE_FILE_BYTES,
  MAX_SERVICE_FILES_TOTAL_BYTES,
  ServiceFileStore,
  serviceFileHostName,
} from "./files.ts";

describe("ServiceFileStore", () => {
  let rootDir: string;
  let store: ServiceFileStore;

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), "deployer-files-"));
    store = new ServiceFileStore(rootDir);
  });

  afterEach(async () => {
    await rm(rootDir, { recursive: true, force: true });
  });

  it("does not create directories when reading a service without metadata", async () => {
    await expect(store.readMetadata("web")).resolves.toBeUndefined();
    await expect(store.read("web")).resolves.toEqual({ files: [] });
    await expect(store.mergeConfig("web", { image: "nginx", replicas: 1 })).resolves.toEqual({
      image: "nginx",
      replicas: 1,
    });
    await expect(stat(join(rootDir, "services", "web"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("writes stable host paths, metadata and exact modes", async () => {
    const files: ServiceFile[] = [
      { target: "/opt/other/config.yaml", content: "other\n" },
      { target: "/etc/app/config.yaml", content: "a: 1\n" },
      { target: "/etc/app/secret.conf", content: "x=y", mode: 0o600 },
    ];
    const reload = ["kill", "-HUP", "1"];

    const mounts = await store.write("web", files, reload);
    expect(mounts).toEqual([
      {
        target: "/opt/other/config.yaml",
        source: join(
          rootDir,
          "services",
          "web",
          "files",
          serviceFileHostName("/opt/other/config.yaml"),
        ),
      },
      {
        target: "/etc/app/config.yaml",
        source: join(
          rootDir,
          "services",
          "web",
          "files",
          serviceFileHostName("/etc/app/config.yaml"),
        ),
      },
      {
        target: "/etc/app/secret.conf",
        source: join(
          rootDir,
          "services",
          "web",
          "files",
          serviceFileHostName("/etc/app/secret.conf"),
        ),
      },
    ]);
    expect(serviceFileHostName("/etc/app/config.yaml")).toBe(
      serviceFileHostName("/etc/app/config.yaml"),
    );
    expect(serviceFileHostName("/etc/app/config.yaml")).toMatch(/^[a-f0-9]{64}-config\.yaml$/);
    expect(serviceFileHostName("/etc/app/config.yaml")).not.toBe(
      serviceFileHostName("/opt/other/config.yaml"),
    );

    const metadata = await store.readMetadata("web");
    expect(metadata).toEqual({
      files: {
        "/etc/app/config.yaml": {
          filename: serviceFileHostName("/etc/app/config.yaml"),
        },
        "/etc/app/secret.conf": {
          filename: serviceFileHostName("/etc/app/secret.conf"),
          mode: 0o600,
        },
        "/opt/other/config.yaml": {
          filename: serviceFileHostName("/opt/other/config.yaml"),
        },
      },
      reload,
    });

    const stored = await store.read("web");
    expect(stored.reload).toEqual(reload);
    expect(stored.files).toEqual([
      { target: "/etc/app/config.yaml", content: "a: 1\n" },
      { target: "/etc/app/secret.conf", content: "x=y", mode: 0o600 },
      { target: "/opt/other/config.yaml", content: "other\n" },
    ]);

    const defaultPath = join(
      rootDir,
      "services",
      "web",
      "files",
      serviceFileHostName("/etc/app/config.yaml"),
    );
    const secretPath = join(
      rootDir,
      "services",
      "web",
      "files",
      serviceFileHostName("/etc/app/secret.conf"),
    );
    expect((await stat(defaultPath)).mode & 0o777).toBe(DEFAULT_SERVICE_FILE_MODE);
    expect((await stat(secretPath)).mode & 0o777).toBe(0o600);
    await expect(readFile(defaultPath, "utf8")).resolves.toBe("a: 1\n");
    await expect(readFile(secretPath, "utf8")).resolves.toBe("x=y");

    const merged = await store.mergeConfig("web", { image: "nginx", replicas: 1 });
    expect(merged).toEqual({
      image: "nginx",
      replicas: 1,
      files: stored.files,
      reload,
    });
  });

  it("rewrites existing files in place to preserve their inode and updates their mode", async () => {
    const target = "/etc/caddy/Caddyfile";
    const path = join(rootDir, "services", "caddy", "files", serviceFileHostName(target));
    await store.write("caddy", [{ target, content: "first" }], ["caddy", "reload"]);
    const before = await stat(path);

    await store.write(
      "caddy",
      [{ target, content: "second version", mode: 0o640 }],
      ["caddy", "reload"],
    );
    const after = await stat(path);
    expect(after.ino).toBe(before.ino);
    expect((after.mode & 0o777).toString(8)).toBe("640");
    await expect(readFile(path, "utf8")).resolves.toBe("second version");
    await expect(store.readMetadata("caddy")).resolves.toMatchObject({
      files: { [target]: { filename: serviceFileHostName(target), mode: 0o640 } },
    });

    // A previously declared read-only mode must not block the in-place rewrite.
    await store.write(
      "caddy",
      [{ target, content: "third version", mode: 0o400 }],
      ["caddy", "reload"],
    );
    const third = await stat(path);
    expect(third.ino).toBe(before.ino);
    expect(third.mode & 0o777).toBe(0o400);
    await expect(readFile(path, "utf8")).resolves.toBe("third version");
  });

  it("removes stale files when the target set changes or all files are dropped", async () => {
    const first = { target: "/etc/app/a.conf", content: "a" };
    const second = { target: "/etc/app/b.conf", content: "b" };
    await store.write("web", [first, second], ["reload"]);
    const filesDir = store.filesDirectory("web");
    const oldA = join(filesDir, serviceFileHostName(first.target));
    const oldB = join(filesDir, serviceFileHostName(second.target));

    await store.write("web", [{ ...first, content: "a2" }], ["reload"]);
    await expect(stat(oldB)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await stat(oldA)).isFile()).toBe(true);
    await expect(store.read("web")).resolves.toEqual({
      files: [{ target: first.target, content: "a2" }],
      reload: ["reload"],
    });

    await store.write("web", [], ["reload"]);
    await expect(stat(oldA)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(filesDir)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(store.read("web")).resolves.toEqual({
      files: [],
      reload: ["reload"],
    });

    await store.write("web", undefined, undefined);
    await expect(stat(store.directory("web"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(store.readMetadata("web")).resolves.toBeUndefined();
  });

  it("keeps reload when there are no files", async () => {
    await store.write("web", undefined, ["reload", "--config", "/etc/app.conf"]);
    await expect(store.read("web")).resolves.toEqual({
      files: [],
      reload: ["reload", "--config", "/etc/app.conf"],
    });
    await expect(store.mergeConfig("web", { image: "nginx", replicas: 1 })).resolves.toEqual({
      image: "nginx",
      replicas: 1,
      reload: ["reload", "--config", "/etc/app.conf"],
    });
    await expect(stat(store.filesDirectory("web"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("validates target paths, duplicates, content, size and modes before writing", async () => {
    const invalidTargets = [
      "",
      "etc/app.conf",
      "/",
      "/etc/",
      "/etc//app.conf",
      "/etc/../app.conf",
      "/etc/./app.conf",
      "/etc/bad name.conf",
      "/etc/bad\\name.conf",
    ];
    for (const target of invalidTargets) {
      await expect(store.write("web", [{ target, content: "x" }], undefined)).rejects.toThrow();
    }
    await expect(
      store.write(
        "web",
        [
          { target: "/etc/a.conf", content: "a" },
          { target: "/etc/a.conf", content: "b" },
        ],
        undefined,
      ),
    ).rejects.toThrow(/duplicate/);
    await expect(
      store.write("web", [{ target: "/etc/a.conf", content: "a\0b" }], undefined),
    ).rejects.toThrow(/NUL/);
    await expect(
      store.write("web", [{ target: "/etc/a.conf", content: "a", mode: -1 }], undefined),
    ).rejects.toThrow(/mode/);
    await expect(
      store.write("web", [{ target: "/etc/a.conf", content: "a", mode: 0o1000 }], undefined),
    ).rejects.toThrow(/mode/);
    await expect(
      store.write("web", [{ target: "/etc/a.conf", content: "a", mode: 1.5 }], undefined),
    ).rejects.toThrow(/mode/);
    await expect(store.write("../evil", undefined, undefined)).rejects.toThrow(/service name/);
    await expect(store.write("bad/name", undefined, undefined)).rejects.toThrow(/service name/);

    await expect(
      store.write(
        "web",
        [{ target: "/etc/a.conf", content: "a".repeat(MAX_SERVICE_FILE_BYTES + 1) }],
        undefined,
      ),
    ).rejects.toThrow(/exceeds/);
    await expect(
      store.write(
        "web",
        Array.from({ length: 5 }, (_, index) => ({
          target: `/etc/f${String(index)}.conf`,
          content: "a".repeat(MAX_SERVICE_FILE_BYTES),
        })),
        undefined,
      ),
    ).rejects.toThrow(/total/);

    await expect(stat(store.directory("web"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("leaves existing files untouched when a later validation fails", async () => {
    const valid = { target: "/etc/app.conf", content: "original" };
    await store.write("web", [valid], ["reload"]);
    const path = join(rootDir, "services", "web", "files", serviceFileHostName(valid.target));
    const metadataBefore = await readFile(store.metadataPath("web"), "utf8");

    await expect(
      store.write("web", [valid, { target: "/etc/bad name.conf", content: "nope" }], ["changed"]),
    ).rejects.toThrow();
    await expect(readFile(path, "utf8")).resolves.toBe("original");
    await expect(readFile(store.metadataPath("web"), "utf8")).resolves.toBe(metadataBefore);

    const oversized = [
      {
        target: "/etc/huge.conf",
        content: "a".repeat(MAX_SERVICE_FILES_TOTAL_BYTES + 1),
      },
    ];
    await expect(store.write("other", oversized, undefined)).rejects.toThrow();
    await expect(stat(store.directory("other"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("removes the service directory on remove", async () => {
    await store.write("web", [{ target: "/etc/app.conf", content: "x" }], undefined);
    await store.remove("web");
    await expect(stat(join(rootDir, "services", "web"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(readdir(join(rootDir, "services"))).resolves.toEqual([]);
  });
});
