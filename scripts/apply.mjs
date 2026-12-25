#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const DEFAULT_TOKEN_PATH = "/etc/deployer/token";
const DEFAULT_BASE_URL = "http://127.0.0.1:8787";
const ACTIONS = new Set(["deploy", "redeploy"]);

/**
 * Parse the command sshd puts in SSH_ORIGINAL_COMMAND for a forced command.
 *
 * The CLI sends `deploy <message>` or `redeploy <message>`. The message is
 * sanitized the same way the controller records commit messages.
 */
export function parseForcedCommand(raw) {
  if (typeof raw !== "string") {
    return { error: "missing SSH_ORIGINAL_COMMAND" };
  }

  const trimmed = raw.trim();
  if (trimmed === "") {
    return { error: "missing command; expected deploy or redeploy" };
  }

  const match = /^([A-Za-z0-9_-]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (match === null) {
    return { error: "invalid command" };
  }

  const action = match[1];
  if (!ACTIONS.has(action)) {
    return { error: `unknown action "${action}"; expected deploy or redeploy` };
  }

  const message = (match[2] ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);

  return { action, message };
}

function tokenFromEnv(env) {
  const raw = env.DEPLOYER_TOKEN;
  if (typeof raw !== "string") return null;
  const token = raw.trim();
  if (token === "") return null;
  if (token.includes("\n") || token.includes("\r")) {
    throw new Error("DEPLOYER_TOKEN must be a single line");
  }
  return token;
}

async function readTokenFile(tokenPath) {
  let token;
  try {
    token = (await readFile(tokenPath, "utf8")).trim();
  } catch (error) {
    throw new Error(
      `cannot read token from ${tokenPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (token === "") {
    throw new Error(`token file ${tokenPath} is empty`);
  }

  return token;
}

async function readToken(options, env) {
  if (options.tokenPath !== undefined) {
    return await readTokenFile(options.tokenPath);
  }

  const tokenPath = env.DEPLOYER_TOKEN_FILE ?? DEFAULT_TOKEN_PATH;
  try {
    return await readTokenFile(tokenPath);
  } catch (error) {
    const fallback = tokenFromEnv(env);
    if (fallback !== null) return fallback;
    throw error;
  }
}

async function readAll(stream) {
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function endpoint(baseUrl, action, message) {
  const path = action === "deploy" ? "/api/apply" : "/api/redeploy";
  const url = new URL(path, baseUrl);
  if (message !== "") {
    url.searchParams.set("message", message);
  }
  return url;
}

function errorDetail(payload, status) {
  if (
    typeof payload === "object" &&
    payload !== null &&
    "error" in payload &&
    typeof payload.error === "string"
  ) {
    return payload.error;
  }
  return `HTTP ${String(status)}`;
}

/**
 * Run one forced-command request. Returns a process exit code.
 */
export async function main(options = {}) {
  const env = options.env ?? process.env;
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  const parsed = parseForcedCommand(options.command ?? env.SSH_ORIGINAL_COMMAND);
  if ("error" in parsed) {
    stderr.write(`deployer-apply: ${parsed.error}\n`);
    return 2;
  }

  let token;
  try {
    token = await readToken(options, env);
  } catch (error) {
    stderr.write(`deployer-apply: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }

  let body;
  if (parsed.action === "deploy") {
    body = options.body ?? (await readAll(options.stdin ?? process.stdin));
    if (body.byteLength === 0) {
      stderr.write("deployer-apply: deploy expects a package tarball on stdin\n");
      return 1;
    }
  }

  const baseUrl = options.baseUrl ?? env.DEPLOYER_URL ?? DEFAULT_BASE_URL;
  let url;
  try {
    url = endpoint(baseUrl, parsed.action, parsed.message);
  } catch {
    stderr.write(`deployer-apply: invalid controller URL "${baseUrl}"\n`);
    return 1;
  }

  const headers = {
    authorization: `Bearer ${token}`,
    accept: "application/json",
  };
  const init = { method: "POST", headers };
  if (body !== undefined) {
    headers["content-type"] = "application/octet-stream";
    init.body = body;
  }

  let response;
  try {
    response = await fetchImpl(url, init);
  } catch (error) {
    stderr.write(
      `deployer-apply: cannot reach the controller at ${url.origin}: ${
        error instanceof Error ? error.message : String(error)
      }\n`,
    );
    return 1;
  }

  const text = await response.text();
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = undefined;
  }

  if (!response.ok) {
    stderr.write(
      `deployer-apply: controller rejected the request: ${errorDetail(payload, response.status)}\n`,
    );
    return 1;
  }

  if (
    typeof payload !== "object" ||
    payload === null ||
    !("status" in payload) ||
    typeof payload.status !== "string"
  ) {
    stderr.write("deployer-apply: unexpected response from the controller\n");
    return 1;
  }

  if ("logs" in payload && typeof payload.logs === "string" && payload.logs !== "") {
    stdout.write(payload.logs.endsWith("\n") ? payload.logs : `${payload.logs}\n`);
  }

  if (payload.status !== "success") {
    stderr.write(`deployer-apply: deploy failed (status: ${payload.status})\n`);
    return 1;
  }

  return 0;
}

function isEntryPoint() {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  process.exitCode = await main();
}
