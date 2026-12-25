import { describe, expect, it } from "vitest";
import {
  MAX_ARGV_LENGTH,
  MAX_ENCODED_PAYLOAD_LENGTH,
  main,
  parseAdminCommand,
  type AdminChild,
  type SpawnAdmin,
} from "./admin.mjs";

function encode(argv: unknown): string {
  return Buffer.from(JSON.stringify(argv), "utf8").toString("base64url");
}

function command(tool: string, argv: unknown): string {
  return `${tool} ${encode(argv)}`;
}

function sink() {
  let text = "";
  return {
    write(chunk: string) {
      text += chunk;
      return true;
    },
    read() {
      return text;
    },
  };
}

function fakeChild() {
  const listeners = new Map<string, ((value: unknown) => void)[]>();
  const child = {
    on(event: string, listener: (value: unknown) => void) {
      const existing = listeners.get(event) ?? [];
      existing.push(listener);
      listeners.set(event, existing);
      return child;
    },
  } as AdminChild;
  return {
    child,
    emit(event: string, value: unknown) {
      for (const listener of listeners.get(event) ?? []) listener(value);
    },
  };
}

describe("parseAdminCommand", () => {
  it("parses secrets and state string arrays", () => {
    expect(parseAdminCommand(command("secrets", ["list", "--json"]))).toEqual({
      tool: "secrets",
      argv: ["list", "--json"],
    });
    expect(
      parseAdminCommand(
        command("state", ["backups", "record-backup", "postgres", "--meta", "a=b"]),
      ),
    ).toEqual({
      tool: "state",
      argv: ["backups", "record-backup", "postgres", "--meta", "a=b"],
    });
  });

  it("rejects missing, unknown and malformed commands", () => {
    expect(parseAdminCommand(undefined)).toHaveProperty("error");
    expect(parseAdminCommand("")).toHaveProperty("error");
    expect(parseAdminCommand("deploy app")).toEqual({
      error: 'unknown admin tool "deploy"; expected secrets or state',
    });
    expect(parseAdminCommand("secrets")).toHaveProperty("error");
    expect(parseAdminCommand("secrets ")).toHaveProperty("error");
    expect(parseAdminCommand(` secrets ${encode(["list"])}`)).toHaveProperty("error");
    expect(parseAdminCommand(`secrets ${encode(["list"])} extra`)).toHaveProperty("error");
    expect(parseAdminCommand("secrets !!!")).toHaveProperty("error");
    expect(parseAdminCommand("secrets abc=")).toHaveProperty("error");
  });

  it("rejects non-canonical base64url, invalid JSON, and non-string arrays", () => {
    const valid = encode(["list"]);
    const padded = `${valid}${"=".repeat((4 - (valid.length % 4)) % 4)}`;
    expect(parseAdminCommand(`secrets ${padded}`)).toHaveProperty("error");

    expect(parseAdminCommand(`secrets ${encode({ argv: ["list"] })}`)).toEqual({
      error: "payload must be a JSON string array",
    });
    expect(parseAdminCommand(`secrets ${encode([])}`)).toEqual({
      error: "payload must contain at least one argument",
    });
    expect(parseAdminCommand(`secrets ${encode(["list", 42])}`)).toEqual({
      error: "payload must contain only strings",
    });
    expect(parseAdminCommand(`secrets ${encode(["list", "a\u0000b"])}`)).toEqual({
      error: "payload arguments cannot contain NUL",
    });

    const badJson = Buffer.from("{not json", "utf8").toString("base64url");
    expect(parseAdminCommand(`state ${badJson}`)).toEqual({
      error: "payload is not valid JSON",
    });
  });

  it("rejects oversized payloads and argument lists", () => {
    expect(parseAdminCommand(`secrets ${"a".repeat(MAX_ENCODED_PAYLOAD_LENGTH + 1)}`)).toEqual({
      error: "admin payload is too large",
    });

    const tooMany = Array.from({ length: MAX_ARGV_LENGTH + 1 }, () => "x");
    expect(parseAdminCommand(command("state", tooMany))).toEqual({
      error: "payload has too many arguments",
    });

    expect(parseAdminCommand(command("secrets", ["x".repeat(2100)]))).toHaveProperty("error");
  });
});

describe("admin main", () => {
  it("dispatches secrets and state to the container CLIs with inherited stdio", async () => {
    const calls: Array<{ command: string; args: string[]; options: unknown }> = [];
    const fake = fakeChild();
    const spawn: SpawnAdmin = (command, args, options) => {
      calls.push({ command, args, options });
      return fake.child;
    };

    const secrets = main({
      command: command("secrets", ["list", "--json"]),
      spawn,
      stderr: sink(),
    });
    fake.emit("close", 0);
    await expect(secrets).resolves.toBe(0);
    expect(calls[0]).toEqual({
      command: "/usr/local/bin/deployer-secrets",
      args: ["list", "--json"],
      options: { stdio: "inherit" },
    });

    const stateFake = fakeChild();
    const stateCalls: Array<{ command: string; args: string[]; options: unknown }> = [];
    const state = main({
      env: { SSH_ORIGINAL_COMMAND: command("state", ["schedule", "show"]) },
      spawn: (childCommand, args, options) => {
        stateCalls.push({ command: childCommand, args, options });
        return stateFake.child;
      },
      stderr: sink(),
    });
    stateFake.emit("close", 0);
    await expect(state).resolves.toBe(0);
    expect(stateCalls[0]).toEqual({
      command: "/usr/local/bin/deployer-state",
      args: ["schedule", "show"],
      options: { stdio: "inherit" },
    });
  });

  it("preserves arbitrary argv strings without shell interpolation", async () => {
    const calls: Array<{ command: string; args: string[] }> = [];
    const fake = fakeChild();
    const argv = ["backups", "record-backup", "postgres", "--label", "a b; $(touch /tmp/x) 'q'"];
    const promise = main({
      command: command("state", argv),
      spawn: (childCommand, args) => {
        calls.push({ command: childCommand, args });
        return fake.child;
      },
      stderr: sink(),
    });
    fake.emit("close", 0);
    await expect(promise).resolves.toBe(0);
    expect(calls).toEqual([{ command: "/usr/local/bin/deployer-state", args: argv }]);
  });

  it("returns child exit codes and reports spawn failures", async () => {
    const fake = fakeChild();
    const promise = main({
      command: command("secrets", ["list"]),
      spawn: () => fake.child,
      stderr: sink(),
    });
    fake.emit("close", 7);
    await expect(promise).resolves.toBe(7);

    const errorFake = fakeChild();
    const stderr = sink();
    const failed = main({
      command: command("secrets", ["list"]),
      spawn: () => errorFake.child,
      stderr,
    });
    errorFake.emit("error", new Error("spawn ENOENT"));
    await expect(failed).resolves.toBe(1);
    expect(stderr.read()).toContain("cannot run /usr/local/bin/deployer-secrets");

    const thrown = sink();
    await expect(
      main({
        command: command("secrets", ["list"]),
        spawn: () => {
          throw new Error("boom");
        },
        stderr: thrown,
      }),
    ).resolves.toBe(1);
    expect(thrown.read()).toContain("boom");
  });

  it("rejects malformed commands before spawning", async () => {
    let spawned = false;
    const stderr = sink();
    await expect(
      main({
        command: "deploy app",
        spawn: () => {
          spawned = true;
          return fakeChild().child;
        },
        stderr,
      }),
    ).resolves.toBe(2);
    expect(spawned).toBe(false);
    expect(stderr.read()).toContain("deployer-admin:");
  });
});
