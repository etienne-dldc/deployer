import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { main } from "./secrets-cli.mjs";

interface FetchCall {
  url: URL;
  init: RequestInit;
}

const directories: string[] = [];

async function tempDir(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "deployer-secrets-cli-"));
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
    stdin?: AsyncIterable<Uint8Array | string>;
    fetchImpl?: typeof fetch;
  } = {},
) {
  const stdout = sink();
  const stderr = sink();
  const env = options.env ?? {};
  const tokenPath =
    options.tokenPath ??
    (env.DEPLOYER_TOKEN_FILE === undefined && env.DEPLOYER_TOKEN === undefined
      ? await tokenFile()
      : undefined);
  const code = await main({
    argv,
    env,
    ...(tokenPath === undefined ? {} : { tokenPath }),
    stdin: options.stdin,
    stdout,
    stderr,
    fetchImpl: options.fetchImpl ?? globalThis.fetch,
  });
  return { code, stdout: stdout.read(), stderr: stderr.read() };
}

const secretsView = {
  groups: [
    {
      name: "app",
      variables: [
        {
          name: "SECRET",
          description: "API secret",
          type: "string",
          secret: true,
          required: true,
          generate: false,
          status: "set",
        },
        {
          name: "GENERATED",
          type: "string",
          secret: true,
          required: false,
          generate: true,
          length: 12,
          status: "default",
        },
        {
          name: "COUNT",
          description: "Port",
          type: "number",
          secret: false,
          required: false,
          generate: false,
          status: "missing",
        },
      ],
    },
  ],
  missing: ["app/SECRET"],
  undeclared: ["old/KEPT"],
};

const restoreResult = {
  restored: { groups: 2, variables: 3 },
  view: {
    groups: [],
    missing: ["app/KEY"],
    undeclared: ["old/KEPT"],
  },
};

describe("secrets CLI help and usage", () => {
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
    expect(stdout.read()).toContain("Usage:");
    expect(stdout.read()).toContain("deployer-secrets set <group> <name>");
    expect(stdout.read()).toContain("deployer-secrets restore <file|->");
    expect(stdout.read()).toContain("DEPLOYER_URL");
    expect(stdout.read()).toContain("DEPLOYER_TOKEN_FILE");
    expect(called).toBe(false);
  });

  it("returns exit code 2 for missing commands and wrong arguments", async () => {
    const cases = [
      [],
      ["unknown"],
      ["list", "--bad"],
      ["set", "app"],
      ["set", "app", "KEY", "extra"],
      ["generate", "app"],
      ["delete", "", "KEY"],
      ["backup", "a", "b"],
      ["restore"],
      ["--help", "extra"],
    ];

    for (const argv of cases) {
      const result = await runCli(argv);
      expect(result.code).toBe(2);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("deployer-secrets:");
    }
  });

  it("reports missing or empty token files before calling the controller", async () => {
    let called = false;
    const fetchImpl = (async () => {
      called = true;
      throw new Error("should not be called");
    }) as typeof fetch;

    const missing = await runCli(["list"], { tokenPath: "/does/not/exist", fetchImpl });
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("cannot read token");

    const directory = await tempDir();
    const emptyToken = await tokenFile(directory, "");
    const empty = await runCli(["list"], { tokenPath: emptyToken, fetchImpl });
    expect(empty.code).toBe(1);
    expect(empty.stderr).toContain("is empty");
    expect(called).toBe(false);
  });
});

describe("secrets CLI commands", () => {
  it("lists secrets in human-readable and JSON form", async () => {
    const calls: FetchCall[] = [];
    const human = await runCli(["list"], { fetchImpl: jsonFetch(secretsView, 200, calls) });

    expect(human.code).toBe(0);
    expect(human.stderr).toBe("");
    expect(human.stdout).toContain("app");
    expect(human.stdout).toContain("SECRET  set [required, secret] - API secret");
    expect(human.stdout).toContain("GENERATED  default [secret, generate, length 12]");
    expect(human.stdout).toContain("COUNT  missing [number] - Port");
    expect(human.stdout).toContain("Missing required: app/SECRET");
    expect(human.stdout).toContain("Undeclared: old/KEPT");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url.origin).toBe("http://127.0.0.1:8787");
    expect(calls[0]?.url.pathname).toBe("/api/secrets");
    expect(calls[0]?.init.method).toBe("GET");
    expect(calls[0]?.init.headers).toMatchObject({
      authorization: "Bearer secret-token",
      accept: "application/json",
    });

    const json = await runCli(["list", "--json"], { fetchImpl: jsonFetch(secretsView) });
    expect(json.code).toBe(0);
    expect(json.stderr).toBe("");
    expect(JSON.parse(json.stdout)).toEqual(secretsView);
    expect(json.stdout.endsWith("\n")).toBe(true);
  });

  it("honors DEPLOYER_URL and DEPLOYER_TOKEN_FILE from the environment", async () => {
    const directory = await tempDir();
    const file = await tokenFile(directory, "env-token\n");
    const calls: FetchCall[] = [];
    const stdout = sink();
    const stderr = sink();

    const code = await main({
      argv: ["list"],
      env: { DEPLOYER_URL: "http://127.0.0.1:9999", DEPLOYER_TOKEN_FILE: file },
      stdout,
      stderr,
      fetchImpl: jsonFetch(secretsView, 200, calls),
    });

    expect(code).toBe(0);
    expect(stderr.read()).toBe("");
    expect(calls[0]?.url.origin).toBe("http://127.0.0.1:9999");
    expect(calls[0]?.url.pathname).toBe("/api/secrets");
    expect(calls[0]?.init.headers).toMatchObject({ authorization: "Bearer env-token" });

    const fallbackCalls: FetchCall[] = [];
    const fallback = await runCli(["list"], {
      env: { DEPLOYER_TOKEN_FILE: "/does/not/exist", DEPLOYER_TOKEN: "fallback-token\n" },
      fetchImpl: jsonFetch(secretsView, 200, fallbackCalls),
    });
    expect(fallback.code).toBe(0);
    expect(fallback.stderr).toBe("");
    expect(fallbackCalls[0]?.init.headers).toMatchObject({
      authorization: "Bearer fallback-token",
    });

    const preferredCalls: FetchCall[] = [];
    const preferred = await runCli(["list"], {
      env: { DEPLOYER_TOKEN_FILE: file, DEPLOYER_TOKEN: "ignored-token" },
      fetchImpl: jsonFetch(secretsView, 200, preferredCalls),
    });
    expect(preferred.code).toBe(0);
    expect(preferredCalls[0]?.init.headers).toMatchObject({
      authorization: "Bearer env-token",
    });

    const multiline = await runCli(["list"], {
      env: { DEPLOYER_TOKEN_FILE: "/does/not/exist", DEPLOYER_TOKEN: "one\ntwo" },
      fetchImpl: jsonFetch(secretsView),
    });
    expect(multiline.code).toBe(1);
    expect(multiline.stderr).toContain("single line");
  });

  it("sets values from stdin, stripping one trailing newline or CRLF", async () => {
    const calls: FetchCall[] = [];
    const fetchImpl = jsonFetch({ name: "SECRET", status: "set" }, 200, calls);
    const tokenPath = await tokenFile();

    const lf = await runCli(["set", "app", "SECRET"], {
      tokenPath,
      stdin: Readable.from(["secret-value\n"]),
      fetchImpl,
    });
    expect(lf.code).toBe(0);
    expect(lf.stdout).toBe("app/SECRET: set\n");
    expect(lf.stderr).toBe("");

    const crlf = await runCli(["set", "app", "SECRET"], {
      tokenPath,
      stdin: Readable.from(["secret-value\r\n"]),
      fetchImpl,
    });
    expect(crlf.code).toBe(0);

    const double = await runCli(["set", "app", "SECRET"], {
      tokenPath,
      stdin: Readable.from(["line\n\n"]),
      fetchImpl,
    });
    expect(double.code).toBe(0);

    const empty = await runCli(["set", "app", "SECRET"], {
      tokenPath,
      stdin: Readable.from([""]),
      fetchImpl,
    });
    expect(empty.code).toBe(0);

    const encoded = await runCli(["set", "my group", "NAME"], {
      tokenPath,
      stdin: Readable.from(["x\n"]),
      fetchImpl,
    });
    expect(encoded.code).toBe(0);
    expect(encoded.stdout).toBe("my group/NAME: set\n");

    expect(calls).toHaveLength(5);
    expect(calls[0]?.url.pathname).toBe("/api/secrets/app/SECRET");
    expect(calls[0]?.init.method).toBe("PUT");
    expect(calls[0]?.init.headers).toMatchObject({
      authorization: "Bearer secret-token",
      "content-type": "application/json",
    });
    expect(JSON.parse(requestBody(calls[0]))).toEqual({ value: "secret-value" });
    expect(JSON.parse(requestBody(calls[1]))).toEqual({ value: "secret-value" });
    expect(JSON.parse(requestBody(calls[2]))).toEqual({ value: "line\n" });
    expect(JSON.parse(requestBody(calls[3]))).toEqual({ value: "" });
    expect(calls[4]?.url.pathname).toBe("/api/secrets/my%20group/NAME");
  });

  it("generates and deletes values and prints their status", async () => {
    const calls: FetchCall[] = [];
    const tokenPath = await tokenFile();
    const fetchImpl = jsonFetch({ name: "GEN", status: "set" }, 200, calls);

    const generated = await runCli(["generate", "app", "GEN"], { tokenPath, fetchImpl });
    expect(generated.code).toBe(0);
    expect(generated.stdout).toBe("app/GEN: set\n");
    expect(generated.stderr).toBe("");
    expect(calls[0]?.url.pathname).toBe("/api/secrets/app/GEN/generate");
    expect(calls[0]?.init.method).toBe("POST");
    expect(calls[0]?.init.body).toBeUndefined();
    expect(calls[0]?.init.headers).toMatchObject({
      authorization: "Bearer secret-token",
    });
    expect(calls[0]?.init.headers).not.toHaveProperty("content-type");

    const deleted = await runCli(["delete", "app", "GEN"], {
      tokenPath,
      fetchImpl: jsonFetch({ name: "GEN", status: "missing" }, 200, calls),
    });
    expect(deleted.code).toBe(0);
    expect(deleted.stdout).toBe("app/GEN: missing\n");
    expect(calls[1]?.url.pathname).toBe("/api/secrets/app/GEN");
    expect(calls[1]?.init.method).toBe("DELETE");
    expect(calls[1]?.init.body).toBeUndefined();
  });

  it("backups to stdout or a 0600 file and keeps data off stderr", async () => {
    const backup = { version: 1, groups: { app: { SECRET: "plaintext" } } };
    const toStdout = await runCli(["backup"], { fetchImpl: jsonFetch(backup) });
    expect(toStdout.code).toBe(0);
    expect(toStdout.stderr).toBe("");
    expect(JSON.parse(toStdout.stdout)).toEqual(backup);
    expect(toStdout.stdout).toBe(`${JSON.stringify(backup, null, 2)}\n`);

    const directory = await tempDir();
    const tokenPath = await tokenFile(directory);
    const file = join(directory, "backup.json");
    const toFile = await runCli(["backup", file], {
      tokenPath,
      fetchImpl: jsonFetch(backup),
    });
    expect(toFile.code).toBe(0);
    expect(toFile.stdout).toBe("");
    expect(toFile.stderr).toContain(`wrote plaintext backup to ${file}`);
    await expect(readFile(file, "utf8")).resolves.toBe(`${JSON.stringify(backup, null, 2)}\n`);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  it("restores from a file or stdin and reports the summary and missing state", async () => {
    const directory = await tempDir();
    const tokenPath = await tokenFile(directory);
    const backup = { version: 1, groups: { app: { SECRET: "plaintext" } } };
    const raw = JSON.stringify(backup);
    const file = join(directory, "backup.json");
    await writeFile(file, raw);

    const calls: FetchCall[] = [];
    const restoredFile = await runCli(["restore", file], {
      tokenPath,
      fetchImpl: jsonFetch(restoreResult, 200, calls),
    });
    expect(restoredFile.code).toBe(0);
    expect(restoredFile.stderr).toBe("");
    expect(restoredFile.stdout).toBe(
      "Restored 3 values across 2 groups.\nMissing required: app/KEY\nUndeclared: old/KEPT\n",
    );
    expect(calls[0]?.url.pathname).toBe("/api/secrets/restore");
    expect(calls[0]?.init.method).toBe("POST");
    expect(calls[0]?.init.headers).toMatchObject({
      authorization: "Bearer secret-token",
      "content-type": "application/json",
    });
    expect(calls[0]?.init.body).toBe(raw);

    const fromStdin = await runCli(["restore", "-"], {
      tokenPath,
      stdin: Readable.from([raw]),
      fetchImpl: jsonFetch(
        {
          restored: { groups: 1, variables: 1 },
          view: { groups: [], missing: [], undeclared: [] },
        },
        200,
        calls,
      ),
    });
    expect(fromStdin.code).toBe(0);
    expect(fromStdin.stdout).toBe("Restored 1 value across 1 group.\nMissing required: none\n");
    expect(calls[1]?.init.body).toBe(raw);
  });

  it("round-trips backup output through restore at the CLI layer", async () => {
    const directory = await tempDir();
    const tokenPath = await tokenFile(directory);
    const backup = {
      version: 1,
      groups: { app: { SECRET: "plaintext", NUMBER: "42" } },
    };
    const file = join(directory, "backup.json");

    const exported = await runCli(["backup", file], {
      tokenPath,
      fetchImpl: jsonFetch(backup),
    });
    expect(exported.code).toBe(0);

    const calls: FetchCall[] = [];
    const imported = await runCli(["restore", file], {
      tokenPath,
      fetchImpl: jsonFetch(restoreResult, 200, calls),
    });
    expect(imported.code).toBe(0);
    expect(JSON.parse(requestBody(calls[0]))).toEqual(backup);
  });

  it("rejects invalid restore JSON and unreadable files before calling the controller", async () => {
    let called = false;
    const fetchImpl = (async () => {
      called = true;
      throw new Error("should not be called");
    }) as typeof fetch;
    const directory = await tempDir();
    const tokenPath = await tokenFile(directory);
    const invalidFile = join(directory, "invalid.json");
    await writeFile(invalidFile, "{not-json");

    const invalid = await runCli(["restore", invalidFile], { tokenPath, fetchImpl });
    expect(invalid.code).toBe(1);
    expect(invalid.stdout).toBe("");
    expect(invalid.stderr).toContain("invalid JSON");

    const invalidStdin = await runCli(["restore", "-"], {
      tokenPath,
      stdin: Readable.from(["["]),
      fetchImpl,
    });
    expect(invalidStdin.code).toBe(1);
    expect(invalidStdin.stderr).toContain("invalid JSON");

    const missing = await runCli(["restore", join(directory, "missing.json")], {
      tokenPath,
      fetchImpl,
    });
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("cannot read backup");
    expect(called).toBe(false);
  });

  it("reports HTTP and network errors on stderr with non-zero exit codes", async () => {
    const tokenPath = await tokenFile();

    const unauthorized = await runCli(["list"], {
      tokenPath,
      fetchImpl: jsonFetch({ error: "unauthorized" }, 401),
    });
    expect(unauthorized.code).toBe(1);
    expect(unauthorized.stdout).toBe("");
    expect(unauthorized.stderr).toContain("unauthorized (HTTP 401)");
    expect(unauthorized.stderr).toContain(tokenPath);
    expect(unauthorized.stderr).not.toContain("secret-token");

    const rejected = await runCli(["set", "app", "COUNT"], {
      tokenPath,
      stdin: Readable.from(["not-a-number\n"]),
      fetchImpl: jsonFetch({ error: "secret app/COUNT: value must be a number" }, 400),
    });
    expect(rejected.code).toBe(1);
    expect(rejected.stdout).toBe("");
    expect(rejected.stderr).toContain("controller rejected the request (HTTP 400)");
    expect(rejected.stderr).toContain("must be a number");

    const network = await runCli(["list"], {
      tokenPath,
      fetchImpl: (async () => {
        throw new Error("connect ECONNREFUSED");
      }) as typeof fetch,
    });
    expect(network.code).toBe(1);
    expect(network.stdout).toBe("");
    expect(network.stderr).toContain("cannot reach the controller at http://127.0.0.1:8787");
    expect(network.stderr).toContain("ECONNREFUSED");

    const malformed = await runCli(["list"], {
      tokenPath,
      fetchImpl: (async () =>
        new Response("{", {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as typeof fetch,
    });
    expect(malformed.code).toBe(1);
    expect(malformed.stderr).toContain("unexpected response");
  });
});
