import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { main } from "./state-cli.mjs";

interface FetchCall {
  url: URL;
  init: RequestInit;
}

const directories: string[] = [];

async function tempDir(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "deployer-state-cli-"));
  directories.push(directory);
  return directory;
}

async function tokenFile(directory?: string, contents = "secret-token\n"): Promise<string> {
  const parent = directory ?? (await tempDir());
  const file = join(parent, "token");
  await writeFile(file, contents, { mode: 0o600 });
  return file;
}

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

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

function requestBody(call: FetchCall | undefined): string {
  const body = call?.init.body;
  if (typeof body !== "string") throw new Error("expected a string request body");
  return body;
}

function jsonFetch(body: unknown, status = 200, calls: FetchCall[] = []): typeof fetch {
  return (async (input: string | URL, init: RequestInit = {}) => {
    calls.push({ url: new URL(String(input)), init });
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
}

async function runCli(
  argv: string[],
  options: {
    env?: NodeJS.ProcessEnv;
    tokenPath?: string;
    fetchImpl?: typeof fetch;
  } = {},
) {
  const stdout = sink();
  const stderr = sink();
  const env = options.env ?? {};
  const tokenPath =
    options.tokenPath ?? (env.DEPLOYER_TOKEN_FILE === undefined ? await tokenFile() : undefined);
  const code = await main({
    argv,
    env,
    ...(tokenPath === undefined ? {} : { tokenPath }),
    stdout,
    stderr,
    fetchImpl: options.fetchImpl ?? globalThis.fetch,
  });
  return { code, stdout: stdout.read(), stderr: stderr.read() };
}

const backupState = {
  service: "postgres",
  lastBackup: {
    at: "2026-02-01T00:00:00.000Z",
    label: "nightly",
    reference: "backup-1",
    metadata: [{ name: "tool", value: "pg_dump" }],
    recordedByRunId: "550e8400-e29b-41d4-a716-446655440000",
  },
  lastRestore: null,
};

const scheduleState = {
  nextRun: {
    at: "2026-03-01T00:00:00.000Z",
    reason: "nightly refresh",
    declaredByRunId: "550e8400-e29b-41d4-a716-446655440000",
    declaredAt: "2026-02-01T00:00:00.000Z",
  },
};

describe("state CLI help and usage", () => {
  it("prints help without reading a token or calling the controller", async () => {
    let called = false;
    const stdout = sink();
    const stderr = sink();
    const code = await main({
      argv: ["--help"],
      env: {},
      tokenPath: "/does/not/exist",
      stdout,
      stderr,
      fetchImpl: (async () => {
        called = true;
        throw new Error("should not be called");
      }) as typeof fetch,
    });

    expect(code).toBe(0);
    expect(stderr.read()).toBe("");
    expect(stdout.read()).toContain("deployer-state backups record-backup <service>");
    expect(stdout.read()).toContain("deployer-state schedule show [--json]");
    expect(stdout.read()).toContain("DEPLOYER_URL");
    expect(stdout.read()).toContain("DEPLOYER_TOKEN_FILE");
    expect(called).toBe(false);
  });

  it("returns exit code 2 for missing commands and wrong arguments", async () => {
    const cases = [
      [],
      ["unknown"],
      ["backups"],
      ["backups", "list", "--bad"],
      ["backups", "show"],
      ["backups", "show", "postgres", "--bad"],
      ["backups", "record-backup"],
      ["backups", "record-backup", "postgres", "--at"],
      ["backups", "record-backup", "postgres", "--meta", "novalue"],
      ["backups", "record-restore", "postgres", "--unknown"],
      ["schedule"],
      ["schedule", "show", "--bad"],
      ["schedule", "clear", "extra"],
      ["--help", "extra"],
    ];

    for (const argv of cases) {
      const result = await runCli(argv);
      expect(result.code).toBe(2);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("deployer-state:");
    }
  });

  it("reports missing or empty token files before calling the controller", async () => {
    let called = false;
    const fetchImpl = (async () => {
      called = true;
      throw new Error("should not be called");
    }) as typeof fetch;

    const missing = await runCli(["schedule", "show"], {
      tokenPath: "/does/not/exist",
      fetchImpl,
    });
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("cannot read token");

    const directory = await tempDir();
    const emptyToken = await tokenFile(directory, "");
    const empty = await runCli(["schedule", "show"], { tokenPath: emptyToken, fetchImpl });
    expect(empty.code).toBe(1);
    expect(empty.stderr).toContain("is empty");
    expect(called).toBe(false);
  });
});

describe("state CLI commands", () => {
  it("lists and shows backup state in human and JSON form", async () => {
    const calls: FetchCall[] = [];
    const list = await runCli(["backups", "list"], {
      fetchImpl: jsonFetch({ backups: [backupState] }, 200, calls),
    });
    expect(list.code).toBe(0);
    expect(list.stderr).toBe("");
    expect(list.stdout).toContain("postgres");
    expect(list.stdout).toContain("last backup:  2026-02-01T00:00:00.000Z label=nightly");
    expect(list.stdout).toContain("reference=backup-1");
    expect(list.stdout).toContain("metadata=tool=pg_dump");
    expect(list.stdout).toContain("last restore: none");
    expect(calls[0]?.url.pathname).toBe("/api/backups");
    expect(calls[0]?.init.method).toBe("GET");
    expect(calls[0]?.init.headers).toMatchObject({
      authorization: "Bearer secret-token",
      accept: "application/json",
    });

    const empty = await runCli(["backups", "list"], {
      fetchImpl: jsonFetch({ backups: [] }),
    });
    expect(empty.stdout).toBe("No backup state recorded.\n");

    const json = await runCli(["backups", "list", "--json"], {
      fetchImpl: jsonFetch({ backups: [backupState] }),
    });
    expect(json.code).toBe(0);
    expect(JSON.parse(json.stdout)).toEqual({ backups: [backupState] });

    const showCalls: FetchCall[] = [];
    const show = await runCli(["backups", "show", "postgres"], {
      fetchImpl: jsonFetch(backupState, 200, showCalls),
    });
    expect(show.code).toBe(0);
    expect(show.stdout).toContain("postgres");
    expect(showCalls[0]?.url.pathname).toBe("/api/backups/postgres");
  });

  it("records backup and restore metadata with options", async () => {
    const backupCalls: FetchCall[] = [];
    const backup = await runCli(
      [
        "backups",
        "record-backup",
        "postgres",
        "--at",
        "2026-02-01T00:00:00Z",
        "--label",
        "nightly",
        "--reference",
        "backup-1",
        "--meta",
        "tool=pg_dump",
        "--meta",
        "note=a=b",
      ],
      { fetchImpl: jsonFetch(backupState, 200, backupCalls) },
    );
    expect(backup.code).toBe(0);
    expect(backup.stdout).toContain("postgres");
    expect(backupCalls[0]?.url.pathname).toBe("/api/backups/postgres/backup");
    expect(backupCalls[0]?.init.method).toBe("PUT");
    expect(JSON.parse(requestBody(backupCalls[0]))).toEqual({
      at: "2026-02-01T00:00:00Z",
      label: "nightly",
      reference: "backup-1",
      metadata: [
        { name: "tool", value: "pg_dump" },
        { name: "note", value: "a=b" },
      ],
    });

    const restoreCalls: FetchCall[] = [];
    const restore = await runCli(["backups", "record-restore", "postgres"], {
      fetchImpl: jsonFetch(backupState, 200, restoreCalls),
    });
    expect(restore.code).toBe(0);
    expect(restoreCalls[0]?.url.pathname).toBe("/api/backups/postgres/restore");
    expect(restoreCalls[0]?.init.method).toBe("PUT");
    expect(JSON.parse(requestBody(restoreCalls[0]))).toEqual({});
  });

  it("shows and clears the next scheduled run", async () => {
    const showCalls: FetchCall[] = [];
    const show = await runCli(["schedule", "show"], {
      fetchImpl: jsonFetch(scheduleState, 200, showCalls),
    });
    expect(show.code).toBe(0);
    expect(show.stdout).toContain("Next run: 2026-03-01T00:00:00.000Z");
    expect(show.stdout).toContain("Reason: nightly refresh");
    expect(show.stdout).toContain("Declared by run: 550e8400");
    expect(showCalls[0]?.url.pathname).toBe("/api/schedule");

    const empty = await runCli(["schedule", "show"], {
      fetchImpl: jsonFetch({ nextRun: null }),
    });
    expect(empty.stdout).toBe("No next run scheduled.\n");

    const json = await runCli(["schedule", "show", "--json"], {
      fetchImpl: jsonFetch(scheduleState),
    });
    expect(JSON.parse(json.stdout)).toEqual(scheduleState);

    const clearCalls: FetchCall[] = [];
    const cleared = await runCli(["schedule", "clear"], {
      fetchImpl: jsonFetch({ nextRun: null }, 200, clearCalls),
    });
    expect(cleared.code).toBe(0);
    expect(cleared.stdout).toBe("Next scheduled run cleared.\n");
    expect(clearCalls[0]?.url.pathname).toBe("/api/schedule");
    expect(clearCalls[0]?.init.method).toBe("DELETE");
  });

  it("honors DEPLOYER_URL and DEPLOYER_TOKEN_FILE and surfaces errors", async () => {
    const directory = await tempDir();
    const file = await tokenFile(directory, "env-token\n");
    const calls: FetchCall[] = [];
    const ok = await runCli(["backups", "list"], {
      env: { DEPLOYER_URL: "http://127.0.0.1:9999", DEPLOYER_TOKEN_FILE: file },
      fetchImpl: jsonFetch({ backups: [] }, 200, calls),
    });
    expect(ok.code).toBe(0);
    expect(calls[0]?.url.origin).toBe("http://127.0.0.1:9999");
    expect(calls[0]?.init.headers).toMatchObject({ authorization: "Bearer env-token" });

    const fallbackCalls: FetchCall[] = [];
    const fallback = await runCli(["backups", "list"], {
      env: { DEPLOYER_TOKEN_FILE: "/does/not/exist", DEPLOYER_TOKEN: "fallback-token\n" },
      fetchImpl: jsonFetch({ backups: [] }, 200, fallbackCalls),
    });
    expect(fallback.code).toBe(0);
    expect(fallback.stderr).toBe("");
    expect(fallbackCalls[0]?.init.headers).toMatchObject({
      authorization: "Bearer fallback-token",
    });

    const preferredCalls: FetchCall[] = [];
    const preferred = await runCli(["backups", "list"], {
      env: { DEPLOYER_TOKEN_FILE: file, DEPLOYER_TOKEN: "ignored-token" },
      fetchImpl: jsonFetch({ backups: [] }, 200, preferredCalls),
    });
    expect(preferred.code).toBe(0);
    expect(preferredCalls[0]?.init.headers).toMatchObject({
      authorization: "Bearer env-token",
    });

    const multiline = await runCli(["backups", "list"], {
      env: { DEPLOYER_TOKEN_FILE: "/does/not/exist", DEPLOYER_TOKEN: "one\ntwo" },
      fetchImpl: jsonFetch({ backups: [] }),
    });
    expect(multiline.code).toBe(1);
    expect(multiline.stderr).toContain("single line");

    const unauthorized = await runCli(["schedule", "show"], {
      fetchImpl: jsonFetch({ error: "unauthorized" }, 401),
    });
    expect(unauthorized.code).toBe(1);
    expect(unauthorized.stderr).toContain("unauthorized (HTTP 401)");

    const notFound = await runCli(["backups", "show", "ghost"], {
      fetchImpl: jsonFetch({ error: 'backup state for service "ghost" not found' }, 404),
    });
    expect(notFound.code).toBe(1);
    expect(notFound.stderr).toContain("backup state for service");
    expect(notFound.stderr).toContain("HTTP 404");

    const badShape = await runCli(["schedule", "show"], {
      fetchImpl: jsonFetch({ nope: true }),
    });
    expect(badShape.code).toBe(1);
    expect(badShape.stderr).toContain("unexpected schedule response");
  });
});
