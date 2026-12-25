import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { main, parseForcedCommand } from "./apply.mjs";

interface FetchCall {
  url: URL;
  init: RequestInit;
}

const directories: string[] = [];

async function tokenFile(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "deployer-apply-"));
  directories.push(directory);
  const file = join(directory, "token");
  await writeFile(file, "secret-token\n", { mode: 0o600 });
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

function jsonFetch(body: unknown, status = 200, calls: FetchCall[] = []): typeof fetch {
  return (async (input: string | URL, init: RequestInit = {}) => {
    calls.push({ url: new URL(String(input)), init });
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
}

describe("parseForcedCommand", () => {
  it("parses deploy and redeploy with sanitized messages", () => {
    expect(parseForcedCommand("deploy infra@0.0.0")).toEqual({
      action: "deploy",
      message: "infra@0.0.0",
    });
    expect(parseForcedCommand("redeploy  hourly\nimage   refresh ")).toEqual({
      action: "redeploy",
      message: "hourly image refresh",
    });
    expect(parseForcedCommand("redeploy")).toEqual({ action: "redeploy", message: "" });
  });

  it("rejects unknown or missing commands", () => {
    expect(parseForcedCommand(undefined)).toHaveProperty("error");
    expect(parseForcedCommand("")).toHaveProperty("error");
    expect(parseForcedCommand("rm -rf /")).toEqual({
      error: 'unknown action "rm"; expected deploy or redeploy',
    });
  });
});

describe("forced-command apply script", () => {
  it("streams a deploy package to /api/apply and prints success logs", async () => {
    const calls: FetchCall[] = [];
    const stdout = sink();
    const stderr = sink();
    const code = await main({
      env: {},
      command: "deploy infra@0.0.0",
      tokenPath: await tokenFile(),
      stdin: Readable.from([Buffer.from("tgz-bytes")]),
      stdout,
      stderr,
      fetchImpl: jsonFetch(
        { runId: "run-1", commit: "abc", status: "success", logs: "converged\n" },
        200,
        calls,
      ),
    });

    expect(code).toBe(0);
    expect(stderr.read()).toBe("");
    expect(stdout.read()).toBe("converged\n");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url.origin).toBe("http://127.0.0.1:8787");
    expect(calls[0]?.url.pathname).toBe("/api/apply");
    expect(calls[0]?.url.searchParams.get("message")).toBe("infra@0.0.0");
    expect(calls[0]?.init.method).toBe("POST");
    expect(calls[0]?.init.headers).toMatchObject({
      authorization: "Bearer secret-token",
      "content-type": "application/octet-stream",
    });
    expect(Buffer.from(calls[0]?.init.body as Uint8Array).toString()).toBe("tgz-bytes");
  });

  it("sends redeploy with no body and URL-encodes the message", async () => {
    const calls: FetchCall[] = [];
    const code = await main({
      env: { SSH_ORIGINAL_COMMAND: "redeploy ship & verify" },
      tokenPath: await tokenFile(),
      stdout: sink(),
      stderr: sink(),
      fetchImpl: jsonFetch(
        { runId: "run-2", commit: "def", status: "success", logs: "" },
        200,
        calls,
      ),
    });

    expect(code).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url.pathname).toBe("/api/redeploy");
    expect(calls[0]?.url.searchParams.get("message")).toBe("ship & verify");
    expect(calls[0]?.init.body).toBeUndefined();
  });

  it("prints failed run logs and exits non-zero when status is not success", async () => {
    const stdout = sink();
    const stderr = sink();
    const code = await main({
      env: {},
      command: "deploy infra@0.0.0",
      tokenPath: await tokenFile(),
      stdin: Readable.from([Buffer.from("tgz-bytes")]),
      stdout,
      stderr,
      fetchImpl: jsonFetch({
        runId: "run-3",
        commit: "abc",
        status: "failed",
        logs: "[error] missing required secrets\n",
      }),
    });

    expect(code).toBe(1);
    expect(stdout.read()).toContain("missing required secrets");
    expect(stderr.read()).toContain("failed");
  });

  it("reports controller errors without leaking the token", async () => {
    const stderr = sink();
    const code = await main({
      env: {},
      command: "deploy infra@0.0.0",
      tokenPath: await tokenFile(),
      body: Buffer.from("tgz-bytes"),
      stdout: sink(),
      stderr,
      fetchImpl: jsonFetch({ error: "unauthorized" }, 401),
    });

    expect(code).toBe(1);
    expect(stderr.read()).toContain("unauthorized");
    expect(stderr.read()).not.toContain("secret-token");
  });

  it("falls back to DEPLOYER_TOKEN when the token file is unavailable", async () => {
    const calls: FetchCall[] = [];
    const code = await main({
      env: {
        DEPLOYER_TOKEN: "env-token\n",
        DEPLOYER_TOKEN_FILE: "/does/not/exist",
        SSH_ORIGINAL_COMMAND: "redeploy",
      },
      stdout: sink(),
      stderr: sink(),
      fetchImpl: jsonFetch(
        { runId: "run-4", commit: "abc", status: "success", logs: "" },
        200,
        calls,
      ),
    });

    expect(code).toBe(0);
    expect(calls[0]?.init.headers).toMatchObject({ authorization: "Bearer env-token" });
  });

  it("prefers the token file over DEPLOYER_TOKEN", async () => {
    const calls: FetchCall[] = [];
    const code = await main({
      env: {
        DEPLOYER_TOKEN: "env-token",
        SSH_ORIGINAL_COMMAND: "redeploy",
      },
      tokenPath: await tokenFile(),
      stdout: sink(),
      stderr: sink(),
      fetchImpl: jsonFetch(
        { runId: "run-5", commit: "abc", status: "success", logs: "" },
        200,
        calls,
      ),
    });

    expect(code).toBe(0);
    expect(calls[0]?.init.headers).toMatchObject({ authorization: "Bearer secret-token" });
  });

  it("rejects multiline DEPLOYER_TOKEN values", async () => {
    const stderr = sink();
    const code = await main({
      env: {
        DEPLOYER_TOKEN: "line-one\nline-two",
        DEPLOYER_TOKEN_FILE: "/does/not/exist",
        SSH_ORIGINAL_COMMAND: "redeploy",
      },
      stdout: sink(),
      stderr,
      fetchImpl: jsonFetch({}),
    });

    expect(code).toBe(1);
    expect(stderr.read()).toContain("single line");
  });

  it("fails without calling the controller for invalid commands or missing tokens", async () => {
    let called = false;
    const fetchImpl = (async () => {
      called = true;
      throw new Error("should not be called");
    }) as typeof fetch;

    const invalid = sink();
    expect(
      await main({
        env: { SSH_ORIGINAL_COMMAND: "shell" },
        tokenPath: await tokenFile(),
        stdout: sink(),
        stderr: invalid,
        fetchImpl,
      }),
    ).toBe(2);

    const missing = sink();
    expect(
      await main({
        env: {},
        command: "redeploy",
        tokenPath: "/does/not/exist",
        stdout: sink(),
        stderr: missing,
        fetchImpl,
      }),
    ).toBe(1);
    expect(missing.read()).toContain("cannot read token");
    expect(called).toBe(false);
  });
});
