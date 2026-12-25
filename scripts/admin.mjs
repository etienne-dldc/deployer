#!/usr/bin/env node
import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const DEFAULT_SECRETS_BIN = "/usr/local/bin/deployer-secrets";
const DEFAULT_STATE_BIN = "/usr/local/bin/deployer-state";
const COMMAND_PATTERN = /^(secrets|state) ([A-Za-z0-9_-]+)$/;

export const MAX_ENCODED_PAYLOAD_LENGTH = 4096;
export const MAX_ARGV_LENGTH = 64;
export const MAX_ARG_LENGTH = 2048;

/**
 * Parse the restricted admin forced command.
 *
 * Accepted forms:
 *   secrets <base64url(JSON string[] argv)>
 *   state <base64url(JSON string[] argv)>
 *
 * The payload is base64url without padding and must round-trip exactly.
 */
export function parseAdminCommand(raw) {
  if (typeof raw !== "string") {
    return { error: "missing SSH_ORIGINAL_COMMAND" };
  }
  if (raw === "") {
    return { error: "missing command; expected secrets or state" };
  }

  const match = COMMAND_PATTERN.exec(raw);
  if (match === null) {
    const space = raw.indexOf(" ");
    const tool = space === -1 ? raw : raw.slice(0, space);
    if (space > 0 && tool !== "secrets" && tool !== "state") {
      return { error: `unknown admin tool "${tool}"; expected secrets or state` };
    }
    return { error: "invalid admin command; expected secrets <payload> or state <payload>" };
  }

  const tool = match[1];
  const payload = match[2];
  if (payload.length > MAX_ENCODED_PAYLOAD_LENGTH) {
    return { error: "admin payload is too large" };
  }

  const bytes = Buffer.from(payload, "base64url");
  if (bytes.length === 0 || bytes.toString("base64url") !== payload) {
    return { error: "malformed base64url payload" };
  }

  let json;
  try {
    json = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return { error: "payload is not valid UTF-8" };
  }

  let parsed;
  try {
    parsed = JSON.parse(json);
  } catch {
    return { error: "payload is not valid JSON" };
  }

  if (!Array.isArray(parsed)) {
    return { error: "payload must be a JSON string array" };
  }
  if (parsed.length === 0) {
    return { error: "payload must contain at least one argument" };
  }
  if (parsed.length > MAX_ARGV_LENGTH) {
    return { error: "payload has too many arguments" };
  }
  for (const arg of parsed) {
    if (typeof arg !== "string") {
      return { error: "payload must contain only strings" };
    }
    if (arg.includes("\u0000")) {
      return { error: "payload arguments cannot contain NUL" };
    }
    if (arg.length > MAX_ARG_LENGTH) {
      return { error: "payload argument is too long" };
    }
  }

  return { tool, argv: parsed };
}

/**
 * Run one restricted admin request. Returns the child process exit code.
 */
export async function main(options = {}) {
  const env = options.env ?? process.env;
  const stderr = options.stderr ?? process.stderr;
  const spawnImpl = options.spawn ?? spawn;

  const parsed = parseAdminCommand(options.command ?? env.SSH_ORIGINAL_COMMAND);
  if ("error" in parsed) {
    stderr.write(`deployer-admin: ${parsed.error}\n`);
    return 2;
  }

  const binary =
    parsed.tool === "secrets"
      ? (options.secretsBin ?? DEFAULT_SECRETS_BIN)
      : (options.stateBin ?? DEFAULT_STATE_BIN);

  return await new Promise((resolve) => {
    let child;
    try {
      child = spawnImpl(binary, parsed.argv, { stdio: "inherit" });
    } catch (error) {
      stderr.write(
        `deployer-admin: cannot run ${binary}: ${
          error instanceof Error ? error.message : String(error)
        }\n`,
      );
      resolve(1);
      return;
    }

    let settled = false;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      resolve(code);
    };

    child.on("error", (error) => {
      stderr.write(`deployer-admin: cannot run ${binary}: ${error.message}\n`);
      finish(1);
    });
    child.on("close", (code) => {
      finish(code ?? 1);
    });
  });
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
