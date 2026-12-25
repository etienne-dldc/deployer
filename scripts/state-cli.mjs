#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const DEFAULT_TOKEN_PATH = "/etc/deployer/token";
const DEFAULT_BASE_URL = "http://127.0.0.1:8787";

const HELP = `Usage:
  deployer-state backups list [--json]
  deployer-state backups show <service> [--json]
  deployer-state backups record-backup <service> [options]
  deployer-state backups record-restore <service> [options]
  deployer-state schedule show [--json]
  deployer-state schedule clear
  deployer-state --help

Host-side CLI for controller-owned backup and next-run state.

Commands:
  backups list [--json]          List recorded per-service backup/restore state.
  backups show SERVICE [--json]  Show one service's backup/restore state.
  backups record-backup SERVICE  Record completed user-owned backup metadata.
  backups record-restore SERVICE Record completed user-owned restore metadata.
  schedule show [--json]         Show the persisted next scheduled run.
  schedule clear                 Clear the persisted next scheduled run.

Record options:
  --at <iso>          Event timestamp (defaults to controller time)
  --label <text>      Short label or location of the backup artifact
  --reference <text>  Opaque identifier or path of the backup artifact
  --meta <name=value> Metadata entry (repeatable)

Environment:
  DEPLOYER_URL          Controller base URL (default: ${DEFAULT_BASE_URL})
  DEPLOYER_TOKEN_FILE   Bearer token file (default: ${DEFAULT_TOKEN_PATH})
  DEPLOYER_TOKEN        Bearer token fallback when the token file is unavailable

The controller only records metadata; perform and verify backups/restores
yourself. Do not put secrets in labels, references or metadata.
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
    headers["content-type"] = "application/json";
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

function assertSnapshot(value, label) {
  if (value === null) return null;
  if (
    !isRecord(value) ||
    typeof value.at !== "string" ||
    !Array.isArray(value.metadata) ||
    (value.label !== undefined && typeof value.label !== "string") ||
    (value.reference !== undefined && typeof value.reference !== "string") ||
    (value.recordedByRunId !== undefined && typeof value.recordedByRunId !== "string")
  ) {
    throw new CliError(`unexpected ${label} response from the controller`);
  }
  for (const entry of value.metadata) {
    if (!isRecord(entry) || typeof entry.name !== "string" || typeof entry.value !== "string") {
      throw new CliError(`unexpected ${label} response from the controller`);
    }
  }
  return value;
}

function assertBackupState(value) {
  if (!isRecord(value) || typeof value.service !== "string") {
    throw new CliError("unexpected backup state response from the controller");
  }
  assertSnapshot(value.lastBackup, "backup state");
  assertSnapshot(value.lastRestore, "backup state");
  return value;
}

function assertScheduledRun(value) {
  if (value === null) return null;
  if (
    !isRecord(value) ||
    typeof value.at !== "string" ||
    (value.reason !== undefined && typeof value.reason !== "string") ||
    (value.declaredByRunId !== undefined && typeof value.declaredByRunId !== "string") ||
    (value.declaredAt !== undefined && typeof value.declaredAt !== "string")
  ) {
    throw new CliError("unexpected schedule response from the controller");
  }
  return value;
}

function assertScheduleState(value) {
  if (!isRecord(value)) {
    throw new CliError("unexpected schedule response from the controller");
  }
  assertScheduledRun(value.nextRun);
  return value;
}

function formatSnapshot(snapshot) {
  if (snapshot === null) return "none";
  const parts = [snapshot.at];
  if (snapshot.label !== undefined) parts.push(`label=${snapshot.label}`);
  if (snapshot.reference !== undefined) parts.push(`reference=${snapshot.reference}`);
  if (snapshot.recordedByRunId !== undefined) parts.push(`run=${snapshot.recordedByRunId}`);
  if (snapshot.metadata.length > 0) {
    parts.push(
      `metadata=${snapshot.metadata.map((entry) => `${entry.name}=${entry.value}`).join(", ")}`,
    );
  }
  return parts.join(" ");
}

function formatBackupState(state) {
  const valid = assertBackupState(state);
  return [
    valid.service,
    `  last backup:  ${formatSnapshot(valid.lastBackup)}`,
    `  last restore: ${formatSnapshot(valid.lastRestore)}`,
  ].join("\n");
}

function formatBackupList(payload) {
  if (!isRecord(payload) || !Array.isArray(payload.backups)) {
    throw new CliError("unexpected backup state response from the controller");
  }
  for (const state of payload.backups) assertBackupState(state);
  if (payload.backups.length === 0) return "No backup state recorded.\n";
  return `${payload.backups.map(formatBackupState).join("\n")}\n`;
}

function formatSchedule(payload) {
  const valid = assertScheduleState(payload);
  const nextRun = valid.nextRun;
  if (nextRun === null) return "No next run scheduled.\n";
  const lines = [`Next run: ${nextRun.at}`];
  if (nextRun.reason !== undefined) lines.push(`Reason: ${nextRun.reason}`);
  if (nextRun.declaredByRunId !== undefined) {
    lines.push(`Declared by run: ${nextRun.declaredByRunId}`);
  }
  if (nextRun.declaredAt !== undefined) lines.push(`Declared at: ${nextRun.declaredAt}`);
  return `${lines.join("\n")}\n`;
}

function usageError(stderr, message) {
  stderr.write(`deployer-state: ${message}\nRun 'deployer-state --help' for usage.\n`);
  return 2;
}

function parseRecordOptions(args, stderr, command) {
  const service = args[0];
  if (service === undefined || service === "") {
    return {
      error: usageError(stderr, `usage: deployer-state backups ${command} <service> [options]`),
    };
  }
  const snapshot = {};
  let rawMetadata;

  for (let index = 1; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    switch (arg) {
      case "--at":
        snapshot.at = nextValue(args, ++index, "--at", stderr);
        break;
      case "--label":
        snapshot.label = nextValue(args, ++index, "--label", stderr);
        break;
      case "--reference":
        snapshot.reference = nextValue(args, ++index, "--reference", stderr);
        break;
      case "--meta": {
        const raw = nextValue(args, ++index, "--meta", stderr);
        const equals = raw.indexOf("=");
        if (equals <= 0) {
          return {
            error: usageError(stderr, "--meta expects <name=value> with a non-empty name"),
          };
        }
        rawMetadata ??= [];
        rawMetadata.push({ name: raw.slice(0, equals), value: raw.slice(equals + 1) });
        break;
      }
      default:
        if (arg.startsWith("-")) {
          return { error: usageError(stderr, `unknown option: ${arg}`) };
        }
        return { error: usageError(stderr, `unexpected argument: ${arg}`) };
    }
  }

  if (rawMetadata !== undefined) snapshot.metadata = rawMetadata;
  return { kind: command, service, snapshot };
}

function nextValue(args, index, flag, stderr) {
  const value = args[index];
  if (value === undefined || value.startsWith("--")) {
    const error = usageError(stderr, `${flag} needs a value`);
    throw Object.assign(new Error("usage"), { usageExit: error });
  }
  return value;
}

function parseCommand(argv, stderr) {
  const [group, command, ...args] = argv;

  if (group === undefined) {
    return { error: usageError(stderr, "missing command") };
  }
  if (group === "--help" || group === "-h") {
    if (argv.length > 1) {
      return { error: usageError(stderr, "--help takes no arguments") };
    }
    return { kind: "help" };
  }

  if (group === "backups") {
    if (command === "list") {
      if (args.length === 0) return { kind: "backups-list", json: false };
      if (args.length === 1 && args[0] === "--json") {
        return { kind: "backups-list", json: true };
      }
      return { error: usageError(stderr, "usage: deployer-state backups list [--json]") };
    }
    if (command === "show") {
      if (args.length === 1 && args[0] !== "") {
        return { kind: "backups-show", service: args[0], json: false };
      }
      if (args.length === 2 && args[0] !== "" && args[1] === "--json") {
        return { kind: "backups-show", service: args[0], json: true };
      }
      return { error: usageError(stderr, "usage: deployer-state backups show <service> [--json]") };
    }
    if (command === "record-backup" || command === "record-restore") {
      try {
        return parseRecordOptions(args, stderr, command);
      } catch (error) {
        if (error instanceof Error && "usageExit" in error) {
          return { error: error.usageExit };
        }
        throw error;
      }
    }
    return { error: usageError(stderr, `unknown backups command: ${command ?? ""}`) };
  }

  if (group === "schedule") {
    if (command === "show") {
      if (args.length === 0) return { kind: "schedule-show", json: false };
      if (args.length === 1 && args[0] === "--json") {
        return { kind: "schedule-show", json: true };
      }
      return { error: usageError(stderr, "usage: deployer-state schedule show [--json]") };
    }
    if (command === "clear") {
      if (args.length > 0) {
        return { error: usageError(stderr, "usage: deployer-state schedule clear") };
      }
      return { kind: "schedule-clear" };
    }
    return { error: usageError(stderr, `unknown schedule command: ${command ?? ""}`) };
  }

  return { error: usageError(stderr, `unknown command: ${group}`) };
}

/**
 * Run one host state CLI request. Returns a process exit code.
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
      case "backups-list": {
        const url = endpoint(baseUrl, ["api", "backups"]);
        const payload = await requestJson(fetchImpl, url, token, tokenSource, {});
        if (parsed.json) {
          stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
        } else {
          stdout.write(formatBackupList(payload));
        }
        return 0;
      }

      case "backups-show": {
        const url = endpoint(baseUrl, ["api", "backups", parsed.service]);
        const payload = await requestJson(fetchImpl, url, token, tokenSource, {});
        if (parsed.json) {
          stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
        } else {
          stdout.write(`${formatBackupState(payload)}\n`);
        }
        return 0;
      }

      case "record-backup":
      case "record-restore": {
        const suffix = parsed.kind === "record-backup" ? "backup" : "restore";
        const url = endpoint(baseUrl, ["api", "backups", parsed.service, suffix]);
        const payload = await requestJson(fetchImpl, url, token, tokenSource, {
          method: "PUT",
          body: JSON.stringify(parsed.snapshot),
        });
        stdout.write(`${formatBackupState(payload)}\n`);
        return 0;
      }

      case "schedule-show": {
        const url = endpoint(baseUrl, ["api", "schedule"]);
        const payload = await requestJson(fetchImpl, url, token, tokenSource, {});
        if (parsed.json) {
          stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
        } else {
          stdout.write(formatSchedule(payload));
        }
        return 0;
      }

      case "schedule-clear": {
        const url = endpoint(baseUrl, ["api", "schedule"]);
        const payload = await requestJson(fetchImpl, url, token, tokenSource, {
          method: "DELETE",
        });
        formatSchedule(payload);
        stdout.write("Next scheduled run cleared.\n");
        return 0;
      }
    }
  } catch (error) {
    if (error instanceof CliError) {
      stderr.write(`deployer-state: ${error.message}\n`);
      return error.exitCode;
    }
    stderr.write(`deployer-state: ${error instanceof Error ? error.message : String(error)}\n`);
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
