import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AdminPayloadError, encodeAdminCommand } from "./admin.ts";
import { HelpRequested, UsageError, parseArgs } from "./args.ts";
import { main, type SshChild, type SpawnSsh } from "./main.ts";

function decodeRemoteCommand(remote: string | undefined): { tool: string; argv: string[] } {
  if (remote === undefined) throw new Error("missing remote command");
  const [tool, payload] = remote.split(" ");
  if (tool === undefined || payload === undefined) throw new Error(`bad remote command: ${remote}`);
  return {
    tool,
    argv: JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as string[],
  };
}

interface FakeChild {
  child: SshChild;
  emit(event: "error" | "close", value: Error | number | null): void;
  emitStdout(chunk: Uint8Array | string): void;
  stdinEndCalls: unknown[][];
  stdinOnCalls: string[];
}

function fakeChild(): FakeChild {
  const listeners = new Map<string, ((value: unknown) => void)[]>();
  const stdoutListeners: ((chunk: Uint8Array | string) => void)[] = [];
  const stdinEndCalls: unknown[][] = [];
  const stdinOnCalls: string[] = [];
  const stdout = {
    on(event: string, listener: (chunk: Uint8Array | string) => void) {
      if (event === "data") stdoutListeners.push(listener);
      return stdout;
    },
  };
  const child = {
    on(event: string, listener: (value: unknown) => void) {
      const existing = listeners.get(event) ?? [];
      existing.push(listener);
      listeners.set(event, existing);
      return child;
    },
    stdin: {
      on(event: string, _listener: (error: Error) => void) {
        stdinOnCalls.push(event);
      },
      end(...args: unknown[]) {
        stdinEndCalls.push(args);
      },
    },
    stdout,
  } as unknown as SshChild;

  return {
    child,
    emit(event, value) {
      for (const listener of listeners.get(event) ?? []) listener(value);
    },
    emitStdout(chunk) {
      for (const listener of stdoutListeners) listener(chunk);
    },
    stdinEndCalls,
    stdinOnCalls,
  };
}

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("CLI admin argument parsing", () => {
  it("parses secrets commands and connection options anywhere", () => {
    expect(parseArgs(["secrets", "list", "--json", "--host", "user@server"], {})).toEqual({
      host: "server",
      user: "user",
      dryRun: false,
      admin: { tool: "secrets", argv: ["list", "--json"] },
    });
    expect(parseArgs(["secrets", "set", "app", "KEY"], { DEPLOY_HOST: "server" })).toEqual({
      host: "server",
      user: "deployer",
      dryRun: false,
      admin: { tool: "secrets", argv: ["set", "app", "KEY"], stdin: "stdin" },
    });
    expect(
      parseArgs(["secrets", "generate", "app", "KEY", "--dry-run"], { DEPLOY_HOST: "server" }),
    ).toMatchObject({
      dryRun: true,
      admin: { tool: "secrets", argv: ["generate", "app", "KEY"] },
    });
    expect(parseArgs(["secrets", "delete", "app", "KEY"], { DEPLOY_HOST: "server" })).toMatchObject(
      {
        admin: { tool: "secrets", argv: ["delete", "app", "KEY"] },
      },
    );
    expect(parseArgs(["secrets", "backup"], { DEPLOY_HOST: "server" })).toMatchObject({
      admin: { tool: "secrets", argv: ["backup"] },
    });
    expect(
      parseArgs(["secrets", "backup", "backup.json"], { DEPLOY_HOST: "server" }),
    ).toMatchObject({
      admin: { tool: "secrets", argv: ["backup"], outputFile: "backup.json" },
    });
    expect(
      parseArgs(["secrets", "restore", "backup.json"], { DEPLOY_HOST: "server" }),
    ).toMatchObject({
      admin: { tool: "secrets", argv: ["restore", "-"], stdin: { file: "backup.json" } },
    });
    expect(parseArgs(["secrets", "restore", "-"], { DEPLOY_HOST: "server" })).toMatchObject({
      admin: { tool: "secrets", argv: ["restore", "-"], stdin: "stdin" },
    });
  });

  it("parses state commands and record options", () => {
    const base = { DEPLOY_HOST: "server" };
    expect(parseArgs(["state", "backups", "list"], base)).toMatchObject({
      admin: { tool: "state", argv: ["backups", "list"] },
    });
    expect(parseArgs(["state", "backups", "show", "postgres", "--json"], base)).toMatchObject({
      admin: { tool: "state", argv: ["backups", "show", "postgres", "--json"] },
    });
    expect(
      parseArgs(
        [
          "state",
          "backups",
          "record-backup",
          "postgres",
          "--at",
          "2026-01-01T00:00:00Z",
          "--label",
          "nightly",
          "--reference",
          "s3://bucket/dump",
          "--meta",
          "tool=pg_dump",
          "--meta",
          "note=a=b",
        ],
        base,
      ),
    ).toMatchObject({
      admin: {
        tool: "state",
        argv: [
          "backups",
          "record-backup",
          "postgres",
          "--at",
          "2026-01-01T00:00:00Z",
          "--label",
          "nightly",
          "--reference",
          "s3://bucket/dump",
          "--meta",
          "tool=pg_dump",
          "--meta",
          "note=a=b",
        ],
      },
    });
    expect(parseArgs(["state", "backups", "record-restore", "postgres"], base)).toMatchObject({
      admin: { tool: "state", argv: ["backups", "record-restore", "postgres"] },
    });
    expect(parseArgs(["state", "schedule", "show", "--json"], base)).toMatchObject({
      admin: { tool: "state", argv: ["schedule", "show", "--json"] },
    });
    expect(parseArgs(["state", "schedule", "clear"], base)).toMatchObject({
      admin: { tool: "state", argv: ["schedule", "clear"] },
    });
  });

  it("prefers --identity over DEPLOY_ADMIN_KEY over DEPLOY_KEY for admin commands", () => {
    const env = {
      DEPLOY_HOST: "server",
      DEPLOY_USER: "env-user",
      DEPLOY_KEY: "/deploy/key",
      DEPLOY_ADMIN_KEY: "/admin/key",
      DEPLOY_PORT: "2222",
    };
    expect(parseArgs(["secrets", "list"], env)).toMatchObject({
      identity: "/admin/key",
      user: "env-user",
      port: 2222,
    });
    expect(parseArgs(["secrets", "list", "--identity", "/flag/key"], env)).toMatchObject({
      identity: "/flag/key",
    });
    expect(parseArgs(["secrets", "list"], { ...env, DEPLOY_ADMIN_KEY: undefined })).toMatchObject({
      identity: "/deploy/key",
    });
    expect(parseArgs(["secrets", "list"], { DEPLOY_HOST: "server" })).not.toHaveProperty(
      "identity",
    );

    expect(parseArgs(["deploy", "a.tgz"], env)).toMatchObject({
      identity: "/deploy/key",
    });
  });

  it("rejects invalid admin usage and oversized payloads", () => {
    const base = { DEPLOY_HOST: "server" };
    const cases: string[][] = [
      ["secrets"],
      ["secrets", "nope"],
      ["secrets", "list", "--bad"],
      ["secrets", "set", "app"],
      ["secrets", "set", "app", "KEY", "extra"],
      ["secrets", "backup", "a", "b"],
      ["secrets", "restore"],
      ["secrets", "restore", "a", "b"],
      ["state"],
      ["state", "nope"],
      ["state", "backups"],
      ["state", "backups", "nope"],
      ["state", "backups", "show"],
      ["state", "backups", "show", "postgres", "--bad"],
      ["state", "backups", "record-backup"],
      ["state", "backups", "record-backup", "postgres", "--meta", "novalue"],
      ["state", "backups", "record-backup", "postgres", "--unknown"],
      ["state", "schedule"],
      ["state", "schedule", "show", "--bad"],
      ["state", "schedule", "clear", "extra"],
    ];
    for (const argv of cases) {
      expect(() => parseArgs(argv, base)).toThrow(UsageError);
    }
    expect(() => parseArgs(["secrets", "list"], {})).toThrow(/missing host/);
    expect(() => parseArgs(["secrets", "list", "--port", "0"], base)).toThrow(/invalid ssh port/);
    expect(() =>
      parseArgs(
        [
          "state",
          "backups",
          "record-backup",
          "postgres",
          "--meta",
          `x=${"a".repeat(1500)}`,
          "--meta",
          `y=${"b".repeat(1500)}`,
          "--meta",
          `z=${"c".repeat(1500)}`,
        ],
        base,
      ),
    ).toThrow(/too large/);
  });

  it("shows admin help", async () => {
    expect(() => parseArgs(["secrets", "--help"], {})).toThrow(HelpRequested);
    const lines: string[] = [];
    const code = await main(["--help"], {}, { outLog: (message) => lines.push(message) });
    expect(code).toBe(0);
    const help = lines.join("\n");
    expect(help).toContain("deployer secrets list");
    expect(help).toContain("deployer state backups record-backup");
    expect(help).toContain("DEPLOY_ADMIN_KEY");
  });
});

describe("admin command encoding", () => {
  it("encodes base64url JSON argv without shell quoting", () => {
    const encoded = encodeAdminCommand("state", ["backups", "show", "a b;$(id)"]);
    expect(encoded).toMatch(/^state [A-Za-z0-9_-]+$/);
    expect(decodeRemoteCommand(encoded)).toEqual({
      tool: "state",
      argv: ["backups", "show", "a b;$(id)"],
    });
  });

  it("rejects invalid payloads", () => {
    expect(() => encodeAdminCommand("secrets", [])).toThrow(AdminPayloadError);
    expect(() => encodeAdminCommand("secrets", ["a".repeat(2100)])).toThrow(AdminPayloadError);
    expect(() => encodeAdminCommand("secrets", ["a\u0000b"])).toThrow(AdminPayloadError);
  });
});

describe("CLI admin transport", () => {
  it("spawns ssh with the encoded command, admin key and inherited output", async () => {
    const fake = fakeChild();
    const errors: string[] = [];
    let call: { command: string; args: string[]; stdio: string[] } | undefined;
    const spawn: SpawnSsh = (command, args, options) => {
      call = { command, args, stdio: options.stdio };
      return fake.child;
    };

    const promise = main(
      ["secrets", "list", "--json"],
      {
        DEPLOY_HOST: "server",
        DEPLOY_USER: "ci",
        DEPLOY_KEY: "/deploy/key",
        DEPLOY_ADMIN_KEY: "/admin/key",
        DEPLOY_PORT: "2222",
      },
      {
        stdinIsTTY: false,
        spawn,
        errorLog: (message) => errors.push(message),
        outLog: () => undefined,
      },
    );

    expect(call?.command).toBe("ssh");
    expect(call?.args).toEqual([
      "-T",
      "-o",
      "StrictHostKeyChecking=accept-new",
      "-o",
      "BatchMode=yes",
      "-p",
      "2222",
      "-i",
      "/admin/key",
      "-o",
      "IdentitiesOnly=yes",
      "ci@server",
      expect.stringMatching(/^secrets [A-Za-z0-9_-]+$/),
    ]);
    expect(decodeRemoteCommand(call?.args.at(-1))).toEqual({
      tool: "secrets",
      argv: ["list", "--json"],
    });
    expect(call?.stdio).toEqual(["ignore", "inherit", "inherit"]);
    expect(fake.stdinEndCalls).toEqual([]);

    fake.emit("close", 0);
    await expect(promise).resolves.toBe(0);
    expect(errors.join("\n")).toContain("target ci@server (secrets)");
  });

  it("uses --identity over DEPLOY_ADMIN_KEY and falls back to DEPLOY_KEY", async () => {
    const calls: string[][] = [];
    const spawn: SpawnSsh = (_command, args) => {
      calls.push(args);
      const fake = fakeChild();
      queueMicrotask(() => fake.emit("close", 0));
      return fake.child;
    };

    await main(
      ["secrets", "list", "--identity", "/flag/key"],
      { DEPLOY_HOST: "server", DEPLOY_ADMIN_KEY: "/admin/key" },
      { spawn, errorLog: () => undefined, outLog: () => undefined },
    );
    expect(calls[0]).toContain("/flag/key");
    expect(calls[0]).not.toContain("/admin/key");

    await main(
      ["state", "schedule", "show"],
      { DEPLOY_HOST: "server", DEPLOY_KEY: "/deploy/key" },
      { spawn, errorLog: () => undefined, outLog: () => undefined },
    );
    expect(calls[1]).toContain("/deploy/key");
    expect(calls[1]?.at(-1)).toMatch(/^state /);
  });

  it("streams set through inherited stdin and never puts the value in argv or dry-run", async () => {
    const fake = fakeChild();
    let call: { args: string[]; stdio: string[] } | undefined;
    const promise = main(
      ["secrets", "set", "app", "KEY"],
      { DEPLOY_HOST: "server" },
      {
        stdinIsTTY: false,
        spawn: (_command, args, options) => {
          call = { args, stdio: options.stdio };
          return fake.child;
        },
        errorLog: () => undefined,
        outLog: () => undefined,
      },
    );
    expect(decodeRemoteCommand(call?.args.at(-1))).toEqual({
      tool: "secrets",
      argv: ["set", "app", "KEY"],
    });
    expect(call?.args.join(" ")).not.toContain("super-secret-value");
    expect(call?.stdio).toEqual(["inherit", "inherit", "inherit"]);
    expect(fake.stdinEndCalls).toEqual([]);
    fake.emit("close", 0);
    await expect(promise).resolves.toBe(0);

    const dryErrors: string[] = [];
    let spawned = false;
    const dry = await main(
      ["secrets", "set", "app", "KEY", "--dry-run"],
      { DEPLOY_HOST: "server" },
      {
        spawn: () => {
          spawned = true;
          return fakeChild().child;
        },
        errorLog: (message) => dryErrors.push(message),
        outLog: () => undefined,
      },
    );
    expect(dry).toBe(0);
    expect(spawned).toBe(false);
    expect(dryErrors.join("\n")).toContain(
      "ssh -T -o StrictHostKeyChecking=accept-new -o BatchMode=yes deployer@server secrets ",
    );
    expect(dryErrors.join("\n")).toContain("< stdin");
    expect(dryErrors.join("\n")).not.toContain("super-secret-value");
  });

  it("reads restore files locally and streams them to remote restore -", async () => {
    const fake = fakeChild();
    const readCalls: string[] = [];
    let call: { args: string[]; stdio: string[] } | undefined;
    const promise = main(
      ["secrets", "restore", "/local/backup.json"],
      { DEPLOY_HOST: "server" },
      {
        stdinIsTTY: false,
        readFile: async (path) => {
          readCalls.push(path);
          return Buffer.from('{"version":1}\n');
        },
        spawn: (_command, args, options) => {
          call = { args, stdio: options.stdio };
          return fake.child;
        },
        errorLog: () => undefined,
        outLog: () => undefined,
      },
    );
    await new Promise((resolve) => setImmediate(resolve));
    expect(readCalls).toEqual(["/local/backup.json"]);
    expect(decodeRemoteCommand(call?.args.at(-1))).toEqual({
      tool: "secrets",
      argv: ["restore", "-"],
    });
    expect(call?.args.join(" ")).not.toContain("/local/backup.json");
    expect(call?.stdio).toEqual(["pipe", "inherit", "inherit"]);
    expect(fake.stdinEndCalls).toEqual([[Buffer.from('{"version":1}\n')]]);
    fake.emit("close", 0);
    await expect(promise).resolves.toBe(0);

    const stdinFake = fakeChild();
    let stdinCall: { args: string[]; stdio: string[] } | undefined;
    const stdinPromise = main(
      ["secrets", "restore", "-"],
      { DEPLOY_HOST: "server" },
      {
        spawn: (_command, args, options) => {
          stdinCall = { args, stdio: options.stdio };
          return stdinFake.child;
        },
        errorLog: () => undefined,
        outLog: () => undefined,
      },
    );
    expect(stdinCall?.stdio).toEqual(["inherit", "inherit", "inherit"]);
    expect(stdinFake.stdinEndCalls).toEqual([]);
    stdinFake.emit("close", 0);
    await expect(stdinPromise).resolves.toBe(0);

    const errors: string[] = [];
    let readErrorSpawned = false;
    const missing = await main(
      ["secrets", "restore", "/missing.json"],
      { DEPLOY_HOST: "server" },
      {
        readFile: async () => {
          throw new Error("ENOENT");
        },
        spawn: () => {
          readErrorSpawned = true;
          return fakeChild().child;
        },
        errorLog: (message) => errors.push(message),
        outLog: () => undefined,
      },
    );
    expect(missing).toBe(1);
    expect(readErrorSpawned).toBe(false);
    expect(errors.join("\n")).toContain("cannot read /missing.json");
  });

  it("prints secrets backup to stdout when no local file is given", async () => {
    const fake = fakeChild();
    let call: { args: string[]; stdio: string[] } | undefined;
    const promise = main(
      ["secrets", "backup"],
      { DEPLOY_HOST: "server" },
      {
        stdinIsTTY: false,
        spawn: (_command, args, options) => {
          call = { args, stdio: options.stdio };
          return fake.child;
        },
        errorLog: () => undefined,
        outLog: () => undefined,
      },
    );
    expect(decodeRemoteCommand(call?.args.at(-1))).toEqual({
      tool: "secrets",
      argv: ["backup"],
    });
    expect(call?.stdio).toEqual(["ignore", "inherit", "inherit"]);
    fake.emit("close", 0);
    await expect(promise).resolves.toBe(0);
  });

  it("captures secrets backup to a local mode-0600 file on success only", async () => {
    const directory = await mkdtemp(join(tmpdir(), "deployer-cli-backup-"));
    directories.push(directory);
    const target = join(directory, "backup.json");

    const fake = fakeChild();
    let call: { args: string[]; stdio: string[] } | undefined;
    const promise = main(
      ["secrets", "backup", target],
      { DEPLOY_HOST: "server" },
      {
        stdinIsTTY: false,
        spawn: (_command, args, options) => {
          call = { args, stdio: options.stdio };
          return fake.child;
        },
        errorLog: () => undefined,
        outLog: () => undefined,
      },
    );
    expect(decodeRemoteCommand(call?.args.at(-1))).toEqual({
      tool: "secrets",
      argv: ["backup"],
    });
    expect(call?.stdio).toEqual(["ignore", "pipe", "inherit"]);
    expect(call?.args.join(" ")).not.toContain(target);

    fake.emitStdout('{"version":1,');
    fake.emitStdout('"groups":{}}\n');
    fake.emit("close", 0);
    await expect(promise).resolves.toBe(0);

    const saved = await readFile(target, "utf8");
    expect(saved).toBe('{"version":1,"groups":{}}\n');
    expect((await stat(target)).mode & 0o777).toBe(0o600);

    const failed = fakeChild();
    const errors: string[] = [];
    const failedPromise = main(
      ["secrets", "backup", target],
      { DEPLOY_HOST: "server" },
      {
        stdinIsTTY: false,
        spawn: () => failed.child,
        errorLog: (message) => errors.push(message),
        outLog: () => undefined,
      },
    );
    failed.emitStdout('{"version":1,"groups":{"bad":{}}}');
    failed.emit("close", 7);
    await expect(failedPromise).resolves.toBe(7);
    expect(await readFile(target, "utf8")).toBe('{"version":1,"groups":{}}\n');

    const connection = fakeChild();
    const connectionErrors: string[] = [];
    const connectionPromise = main(
      ["secrets", "backup", target],
      { DEPLOY_HOST: "server" },
      {
        stdinIsTTY: false,
        spawn: () => connection.child,
        errorLog: (message) => connectionErrors.push(message),
        outLog: () => undefined,
      },
    );
    connection.emit("close", 255);
    await expect(connectionPromise).resolves.toBe(1);
    expect(connectionErrors.join("\n")).toContain("ssh connection failed");
    expect(await readFile(target, "utf8")).toBe('{"version":1,"groups":{}}\n');
  });

  it("reports local backup write failures and dry-run file redirections", async () => {
    const fake = fakeChild();
    const errors: string[] = [];
    const promise = main(
      ["secrets", "backup", "/missing/dir/backup.json"],
      { DEPLOY_HOST: "server" },
      {
        stdinIsTTY: false,
        spawn: () => fake.child,
        errorLog: (message) => errors.push(message),
        outLog: () => undefined,
      },
    );
    fake.emitStdout("{}");
    fake.emit("close", 0);
    await expect(promise).resolves.toBe(1);
    expect(errors.join("\n")).toContain("cannot write /missing/dir/backup.json");

    const dryErrors: string[] = [];
    let spawned = false;
    const dry = await main(
      ["secrets", "restore", "/local/backup.json", "--dry-run"],
      { DEPLOY_HOST: "server" },
      {
        readFile: async () => {
          throw new Error("must not read on dry-run");
        },
        spawn: () => {
          spawned = true;
          return fakeChild().child;
        },
        errorLog: (message) => dryErrors.push(message),
        outLog: () => undefined,
      },
    );
    expect(dry).toBe(0);
    expect(spawned).toBe(false);
    expect(dryErrors.join("\n")).toContain("< /local/backup.json");
  });

  it("preserves admin exit codes and reports ssh failures", async () => {
    const exited = fakeChild();
    const failed = main(
      ["state", "schedule", "clear"],
      { DEPLOY_HOST: "server" },
      {
        stdinIsTTY: false,
        spawn: () => exited.child,
        errorLog: () => undefined,
        outLog: () => undefined,
      },
    );
    exited.emit("close", 42);
    await expect(failed).resolves.toBe(42);

    const errors: string[] = [];
    const code = await main(
      ["state", "schedule", "show"],
      { DEPLOY_HOST: "server" },
      {
        stdinIsTTY: false,
        spawn: () => {
          throw new Error("cannot start process");
        },
        errorLog: (message) => errors.push(message),
        outLog: () => undefined,
      },
    );
    expect(code).toBe(1);
    expect(errors.join("\n")).toContain("cannot run ssh: cannot start process");
  });
});
