import { describe, expect, it } from "vitest";
import { main, type SshChild, type SpawnSsh } from "./main.ts";

interface FakeChild {
  child: SshChild;
  emit(event: "error" | "close", value: Error | number | null): void;
  stdinEndCalls: unknown[][];
  stdinOnCalls: string[];
}

function fakeChild(): FakeChild {
  const listeners = new Map<string, ((value: unknown) => void)[]>();
  const stdinEndCalls: unknown[][] = [];
  const stdinOnCalls: string[] = [];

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
  } as unknown as SshChild;

  return {
    child,
    emit(event, value) {
      for (const listener of listeners.get(event) ?? []) listener(value);
    },
    stdinEndCalls,
    stdinOnCalls,
  };
}

describe("main redeploy", () => {
  it("prints the ssh command on dry-run without reading a file or spawning", async () => {
    const readCalls: string[] = [];
    const errors: string[] = [];
    let spawned = false;

    const code = await main(
      [
        "redeploy",
        "--host",
        "deploy.example.com",
        "--message",
        "hourly image refresh",
        "--dry-run",
      ],
      {},
      {
        stdinIsTTY: false,
        readFile: async (path) => {
          readCalls.push(path);
          throw new Error("must not read a local file");
        },
        spawn: () => {
          spawned = true;
          throw new Error("must not spawn on dry-run");
        },
        errorLog: (message) => errors.push(message),
        outLog: () => undefined,
      },
    );

    expect(code).toBe(0);
    expect(readCalls).toEqual([]);
    expect(spawned).toBe(false);
    const output = errors.join("\n");
    expect(output).toContain("target deployer@deploy.example.com (hourly image refresh)");
    expect(output).toContain(
      "ssh -T -o StrictHostKeyChecking=accept-new -o BatchMode=yes deployer@deploy.example.com redeploy hourly image refresh",
    );
    expect(output).not.toContain(" < ");
  });

  it("defaults the redeploy message to manual redeploy and sanitizes env messages", async () => {
    const lines: string[] = [];
    const dependencies = {
      stdinIsTTY: true,
      readFile: async () => {
        throw new Error("must not read a local file");
      },
      spawn: () => {
        throw new Error("must not spawn on dry-run");
      },
      errorLog: (message: string) => lines.push(message),
      outLog: () => undefined,
    };

    await expect(
      main(["redeploy", "--host", "server", "--dry-run"], {}, dependencies),
    ).resolves.toBe(0);
    expect(lines.join("\n")).toContain("target deployer@server (manual redeploy)");
    expect(lines.join("\n")).toContain("deployer@server redeploy manual redeploy");

    const envLines: string[] = [];
    await expect(
      main(
        ["redeploy", "--host", "server", "--dry-run"],
        { DEPLOY_MESSAGE: "  hourly; refresh  " },
        { ...dependencies, errorLog: (message: string) => envLines.push(message) },
      ),
    ).resolves.toBe(0);
    expect(envLines.join("\n")).toContain("deployer@server redeploy hourly refresh");
  });

  it("spawns ssh without piping stdin and forwards the remote exit code", async () => {
    const fake = fakeChild();
    const errors: string[] = [];
    let call: { command: string; args: string[]; stdio: string[] } | undefined;
    const spawn: SpawnSsh = (command, args, options) => {
      call = { command, args, stdio: options.stdio };
      return fake.child;
    };

    const promise = main(
      ["redeploy", "--host", "server", "--message", "hourly image refresh"],
      {},
      {
        stdinIsTTY: true,
        readFile: async () => {
          throw new Error("must not read a local file");
        },
        spawn,
        errorLog: (message) => errors.push(message),
        outLog: () => undefined,
      },
    );

    expect(call?.command).toBe("ssh");
    expect(call?.args.at(-1)).toBe("redeploy hourly image refresh");
    expect(call?.stdio).toEqual(["ignore", "inherit", "inherit"]);
    expect(fake.stdinOnCalls).toEqual([]);
    expect(fake.stdinEndCalls).toEqual([]);

    fake.emit("close", 0);
    await expect(promise).resolves.toBe(0);
    expect(errors.join("\n")).toContain("target deployer@server (hourly image refresh)");
  });

  it("reports ssh exit 255 as a connection failure and preserves other exit codes", async () => {
    const connectionFailure = fakeChild();
    const errors: string[] = [];
    const failed = main(
      ["redeploy", "--host", "server"],
      {},
      {
        stdinIsTTY: false,
        readFile: async () => {
          throw new Error("must not read a local file");
        },
        spawn: () => connectionFailure.child,
        errorLog: (message) => errors.push(message),
        outLog: () => undefined,
      },
    );
    connectionFailure.emit("close", 255);
    await expect(failed).resolves.toBe(1);
    expect(errors.join("\n")).toContain("ssh connection failed");

    const exited = fakeChild();
    const withCode = main(
      ["redeploy", "--host", "server"],
      {},
      {
        stdinIsTTY: false,
        readFile: async () => {
          throw new Error("must not read a local file");
        },
        spawn: () => exited.child,
        errorLog: () => undefined,
        outLog: () => undefined,
      },
    );
    exited.emit("close", 42);
    await expect(withCode).resolves.toBe(42);
  });

  it("reports a spawn error as exit code 1", async () => {
    const errors: string[] = [];
    const code = await main(
      ["redeploy", "--host", "server"],
      {},
      {
        stdinIsTTY: false,
        readFile: async () => {
          throw new Error("must not read a local file");
        },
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
