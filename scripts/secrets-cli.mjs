#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const DEFAULT_TOKEN_PATH = "/etc/deployer/token";
const DEFAULT_BASE_URL = "http://127.0.0.1:8787";

const HELP = `Usage:
  deployer-secrets list [--json]
  deployer-secrets set <group> <name> < value
  deployer-secrets generate <group> <name>
  deployer-secrets delete <group> <name>
  deployer-secrets backup [file]
  deployer-secrets restore <file|->
  deployer-secrets --help

Host-side CLI for the deployer controller.

Commands:
  list [--json]       Show declared secrets, statuses, missing and undeclared
                      values. --json prints the controller response as JSON.
  set GROUP NAME      Set one secret from stdin. One trailing newline or CRLF
                      is stripped; the value never appears in process args.
  generate GROUP NAME Generate a new value for a generate: true declaration.
  delete GROUP NAME   Clear the stored value (declaration/default remain).
  backup [file]       Print the plaintext JSON backup to stdout, or write it
                      to file (mode 0600 when created).
  restore <file|->    Validate and merge a JSON backup from a file or stdin.

Environment:
  DEPLOYER_URL          Controller base URL (default: ${DEFAULT_BASE_URL})
  DEPLOYER_TOKEN_FILE   Bearer token file (default: ${DEFAULT_TOKEN_PATH})
  DEPLOYER_TOKEN        Bearer token fallback when the token file is unavailable

Backups contain plaintext secret values; treat backup files as sensitive.
`;

class CliError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.exitCode = exitCode;
  }
}

function tokenFromEnv(env) {
  const raw = env.DEPLOYER_TOKEN;
  if (typeof raw !== "string") return null;
  const token = raw.trim();
  if (token === "") return null;
  if (token.includes("\n") || token.includes("\r")) {
    throw new CliError("DEPLOYER_TOKEN must be a single line");
  }
  return token;
}

async function readTokenFile(tokenPath) {
  let token;
  try {
    token = (await readFile(tokenPath, "utf8")).trim();
  } catch (error) {
    throw new CliError(
      `cannot read token from ${tokenPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (token === "") {
    throw new CliError(`token file ${tokenPath} is empty`);
  }
  return token;
}

async function readToken(options, env) {
  if (options.tokenPath !== undefined) {
    return { token: await readTokenFile(options.tokenPath), tokenSource: options.tokenPath };
  }

  const tokenPath = env.DEPLOYER_TOKEN_FILE ?? DEFAULT_TOKEN_PATH;
  try {
    return { token: await readTokenFile(tokenPath), tokenSource: tokenPath };
  } catch (error) {
    const fallback = tokenFromEnv(env);
    if (fallback !== null) {
      return { token: fallback, tokenSource: "DEPLOYER_TOKEN environment variable" };
    }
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

function stripOneTrailingNewline(value) {
  if (value.endsWith("\r\n")) return value.slice(0, -2);
  if (value.endsWith("\n")) return value.slice(0, -1);
  return value;
}

function endpoint(baseUrl, segments) {
  let url;
  try {
    url = new URL(`/${segments.map(encodeURIComponent).join("/")}`, baseUrl);
  } catch {
    throw new CliError(`invalid controller URL ${JSON.stringify(baseUrl)}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new CliError(`invalid controller URL ${JSON.stringify(baseUrl)}`);
  }
  return url;
}

function errorDetail(payload, status) {
  if (
    typeof payload === "object" &&
    payload !== null &&
    "error" in payload &&
    typeof payload.error === "string" &&
    payload.error !== ""
  ) {
    return payload.error;
  }
  return `HTTP ${String(status)}`;
}

async function requestJson(fetchImpl, url, token, tokenSource, init) {
  const headers = {
    authorization: `Bearer ${token}`,
    accept: "application/json",
  };
  const requestInit = { method: init.method ?? "GET", headers };
  if (init.body !== undefined) {
    headers["content-type"] = init.contentType ?? "application/json";
    requestInit.body = init.body;
  }

  let response;
  try {
    response = await fetchImpl(url, requestInit);
  } catch (error) {
    throw new CliError(
      `cannot reach the controller at ${url.origin}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  const text = await response.text();
  let payload;
  try {
    payload = text === "" ? undefined : JSON.parse(text);
  } catch {
    payload = undefined;
  }

  if (!response.ok) {
    if (response.status === 401) {
      throw new CliError(`unauthorized (HTTP 401); check ${tokenSource}`);
    }
    const detail = errorDetail(payload, response.status);
    const statusSuffix =
      detail === `HTTP ${String(response.status)}` ? "" : ` (HTTP ${String(response.status)})`;
    throw new CliError(`controller rejected the request${statusSuffix}: ${detail}`);
  }

  if (payload === undefined) {
    throw new CliError("unexpected response from the controller (invalid JSON)");
  }
  return payload;
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertSecretsView(payload) {
  if (
    !isRecord(payload) ||
    !Array.isArray(payload.groups) ||
    !Array.isArray(payload.missing) ||
    !Array.isArray(payload.undeclared)
  ) {
    throw new CliError("unexpected secrets response from the controller");
  }
  for (const group of payload.groups) {
    if (!isRecord(group) || typeof group.name !== "string" || !Array.isArray(group.variables)) {
      throw new CliError("unexpected secrets response from the controller");
    }
    for (const variable of group.variables) {
      if (
        !isRecord(variable) ||
        typeof variable.name !== "string" ||
        typeof variable.status !== "string"
      ) {
        throw new CliError("unexpected secrets response from the controller");
      }
    }
  }
  return payload;
}

function formatSecretsView(payload) {
  const view = assertSecretsView(payload);
  const lines = [];

  if (view.groups.length === 0) {
    lines.push("No secret declarations.");
  }
  for (const group of view.groups) {
    lines.push(group.name);
    for (const variable of group.variables) {
      const flags = [];
      if (variable.required) flags.push("required");
      if (variable.secret) flags.push("secret");
      if (variable.generate) flags.push("generate");
      if (typeof variable.type === "string" && variable.type !== "string") {
        flags.push(variable.type);
      }
      if (typeof variable.length === "number") {
        flags.push(`length ${String(variable.length)}`);
      }
      let line = `  ${variable.name}  ${variable.status}`;
      if (flags.length > 0) line += ` [${flags.join(", ")}]`;
      if (typeof variable.description === "string" && variable.description !== "") {
        line += ` - ${variable.description}`;
      }
      lines.push(line);
    }
  }

  lines.push(
    `Missing required: ${view.missing.length === 0 ? "none" : view.missing.map(String).join(", ")}`,
  );
  lines.push(
    `Undeclared: ${view.undeclared.length === 0 ? "none" : view.undeclared.map(String).join(", ")}`,
  );
  return `${lines.join("\n")}\n`;
}

function formatVariableStatus(payload, group, name) {
  if (!isRecord(payload) || typeof payload.status !== "string") {
    throw new CliError("unexpected response from the controller");
  }
  return `${group}/${name}: ${payload.status}\n`;
}

function formatRestoreResult(payload) {
  if (
    !isRecord(payload) ||
    !isRecord(payload.restored) ||
    typeof payload.restored.groups !== "number" ||
    typeof payload.restored.variables !== "number" ||
    !isRecord(payload.view) ||
    !Array.isArray(payload.view.missing)
  ) {
    throw new CliError("unexpected restore response from the controller");
  }

  const variableCount = payload.restored.variables;
  const groupCount = payload.restored.groups;
  const lines = [
    `Restored ${String(variableCount)} value${variableCount === 1 ? "" : "s"} across ${String(groupCount)} group${groupCount === 1 ? "" : "s"}.`,
    `Missing required: ${payload.view.missing.length === 0 ? "none" : payload.view.missing.map(String).join(", ")}`,
  ];
  if (Array.isArray(payload.view.undeclared) && payload.view.undeclared.length > 0) {
    lines.push(`Undeclared: ${payload.view.undeclared.map(String).join(", ")}`);
  }
  return `${lines.join("\n")}\n`;
}

function usageError(stderr, message) {
  stderr.write(`deployer-secrets: ${message}\nRun 'deployer-secrets --help' for usage.\n`);
  return 2;
}

function parseCommand(argv, stderr) {
  const [command, ...args] = argv;

  if (command === undefined) {
    return { error: usageError(stderr, "missing command") };
  }
  if (command === "--help" || command === "-h") {
    if (args.length > 0) {
      return { error: usageError(stderr, "--help takes no arguments") };
    }
    return { kind: "help" };
  }

  switch (command) {
    case "list": {
      if (args.length === 0) return { kind: "list", json: false };
      if (args.length === 1 && args[0] === "--json") return { kind: "list", json: true };
      return { error: usageError(stderr, "usage: deployer-secrets list [--json]") };
    }
    case "set":
    case "generate":
    case "delete": {
      if (args.length !== 2 || args[0] === "" || args[1] === "") {
        return { error: usageError(stderr, `usage: deployer-secrets ${command} <group> <name>`) };
      }
      return { kind: command, group: args[0], name: args[1] };
    }
    case "backup": {
      if (args.length > 1) {
        return { error: usageError(stderr, "usage: deployer-secrets backup [file]") };
      }
      if (args.length === 1 && args[0] === "") {
        return { error: usageError(stderr, "usage: deployer-secrets backup [file]") };
      }
      return { kind: "backup", file: args[0] };
    }
    case "restore": {
      if (args.length !== 1 || args[0] === "") {
        return { error: usageError(stderr, "usage: deployer-secrets restore <file|->") };
      }
      return { kind: "restore", file: args[0] };
    }
    default:
      return { error: usageError(stderr, `unknown command "${command}"`) };
  }
}

/**
 * Run one secrets CLI request. Returns a process exit code.
 */
export async function main(options = {}) {
  const env = options.env ?? process.env;
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const argv = options.argv ?? process.argv.slice(2);

  const parsed = parseCommand(argv, stderr);
  if ("error" in parsed) return parsed.error;
  if (parsed.kind === "help") {
    stdout.write(HELP);
    return 0;
  }

  try {
    const { token, tokenSource } = await readToken(options, env);
    const baseUrl = options.baseUrl ?? env.DEPLOYER_URL ?? DEFAULT_BASE_URL;

    switch (parsed.kind) {
      case "list": {
        const url = endpoint(baseUrl, ["api", "secrets"]);
        const payload = await requestJson(fetchImpl, url, token, tokenSource, {});
        if (parsed.json) {
          stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
        } else {
          stdout.write(formatSecretsView(payload));
        }
        return 0;
      }

      case "set": {
        const raw = await readAll(options.stdin ?? process.stdin);
        const value = stripOneTrailingNewline(raw.toString("utf8"));
        const url = endpoint(baseUrl, ["api", "secrets", parsed.group, parsed.name]);
        const payload = await requestJson(fetchImpl, url, token, tokenSource, {
          method: "PUT",
          body: JSON.stringify({ value }),
        });
        stdout.write(formatVariableStatus(payload, parsed.group, parsed.name));
        return 0;
      }

      case "generate": {
        const url = endpoint(baseUrl, ["api", "secrets", parsed.group, parsed.name, "generate"]);
        const payload = await requestJson(fetchImpl, url, token, tokenSource, {
          method: "POST",
        });
        stdout.write(formatVariableStatus(payload, parsed.group, parsed.name));
        return 0;
      }

      case "delete": {
        const url = endpoint(baseUrl, ["api", "secrets", parsed.group, parsed.name]);
        const payload = await requestJson(fetchImpl, url, token, tokenSource, {
          method: "DELETE",
        });
        stdout.write(formatVariableStatus(payload, parsed.group, parsed.name));
        return 0;
      }

      case "backup": {
        const url = endpoint(baseUrl, ["api", "secrets", "backup"]);
        const payload = await requestJson(fetchImpl, url, token, tokenSource, {});
        const text = `${JSON.stringify(payload, null, 2)}\n`;
        if (parsed.file === undefined) {
          stdout.write(text);
        } else {
          try {
            await writeFile(parsed.file, text, { mode: 0o600 });
          } catch (error) {
            throw new CliError(
              `cannot write backup to ${parsed.file}: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          }
          stderr.write(`deployer-secrets: wrote plaintext backup to ${parsed.file}\n`);
        }
        return 0;
      }

      case "restore": {
        const source = parsed.file === "-" ? "stdin" : parsed.file;
        let raw;
        if (parsed.file === "-") {
          raw = (await readAll(options.stdin ?? process.stdin)).toString("utf8");
        } else {
          try {
            raw = await readFile(parsed.file, "utf8");
          } catch (error) {
            throw new CliError(
              `cannot read backup from ${parsed.file}: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          }
        }
        try {
          JSON.parse(raw);
        } catch {
          throw new CliError(`invalid JSON from ${source}`);
        }

        const url = endpoint(baseUrl, ["api", "secrets", "restore"]);
        const payload = await requestJson(fetchImpl, url, token, tokenSource, {
          method: "POST",
          body: raw,
        });
        stdout.write(formatRestoreResult(payload));
        return 0;
      }
    }
  } catch (error) {
    if (error instanceof CliError) {
      stderr.write(`deployer-secrets: ${error.message}\n`);
      return error.exitCode;
    }
    stderr.write(`deployer-secrets: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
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
