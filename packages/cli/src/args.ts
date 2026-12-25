import { AdminPayloadError, encodeAdminCommand, type AdminTool } from "./admin.ts";

/** Options shared by deploy, redeploy and admin commands. */
export interface CommonOptions {
  message?: string;
  host: string;
  user: string;
  identity?: string;
  port?: number;
  dryRun: boolean;
}

/** Options parsed from the command line and environment for `deploy`. */
export interface DeployOptions extends CommonOptions {
  file: string;
}

/** Options parsed from the command line and environment for `redeploy`. */
export interface RedeployOptions extends CommonOptions {}

export type AdminStdin = "stdin" | { file: string };

export interface AdminCommand {
  tool: AdminTool;
  /** Arguments forwarded to the container CLI. */
  argv: string[];
  /** Local stdin source for `set`/`restore -`, or `{ file }` for local files. */
  stdin?: AdminStdin;
  /** Local output file for `secrets backup [file]`. */
  outputFile?: string;
}

/** Options parsed from the command line and environment for admin commands. */
export interface AdminOptions extends CommonOptions {
  admin: AdminCommand;
}

export type CliOptions = DeployOptions | RedeployOptions | AdminOptions;

export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

/** `-h`/`--help`: print the usage and exit successfully. */
export class HelpRequested extends Error {
  constructor() {
    super(USAGE);
    this.name = "HelpRequested";
  }
}

export const USAGE = `usage:
  deployer deploy <package.tgz> [options]
  deployer redeploy [options]
  deployer secrets list [--json] [options]
  deployer secrets set <group> <name> [options]
  deployer secrets generate <group> <name> [options]
  deployer secrets delete <group> <name> [options]
  deployer secrets backup [file] [options]
  deployer secrets restore <file|-> [options]
  deployer state backups list [--json] [options]
  deployer state backups show <service> [--json] [options]
  deployer state backups record-backup <service> [options]
  deployer state backups record-restore <service> [options]
  deployer state schedule show [--json] [options]
  deployer state schedule clear [options]

\`deploy\` sends the .tgz produced by \`npm pack\` (or \`pnpm pack\`) after the
package is built. Building and packing belong to the deploy repository.
\`redeploy\` sends no package: it asks the controller to apply the last stored
package again without a build.
\`secrets\` and \`state\` run the containerized admin CLIs over SSH and require an
admin key. \`secrets set\` streams stdin; \`secrets restore\` reads a local file
(or stdin for "-") and streams it; \`secrets backup [file]\` prints to stdout or
writes the local file on success (mode 0600).

options:
  --message <text>    message recorded in the deploy history
                      (redeploy default: manual redeploy)
  --host <host>       host running the controller (or DEPLOY_HOST)
  --user <user>       ssh user (default: deployer, or DEPLOY_USER)
  --identity <path>   ssh private key (deploy/redeploy: DEPLOY_KEY; secrets/state:
                      DEPLOY_ADMIN_KEY, then DEPLOY_KEY, else ssh config)
  --port <port>       ssh port (default: 22, or DEPLOY_PORT)
  --dry-run           print the command instead of sending
  --at <iso>          state record-backup/record-restore event timestamp
  --label <text>      state record-backup/record-restore label
  --reference <text>  state record-backup/record-restore reference
  --meta <name=value> repeatable state record-backup/record-restore metadata
  -h, --help          show this message`;

/**
 * Parse a deploy, redeploy or admin command.
 *
 * `--host` also accepts `user@host`, which saves repeating `--user` in CI.
 */
export function parseArgs(rawArgv: string[], env: NodeJS.ProcessEnv): CliOptions {
  const argv = rawArgv[0] === "--" ? rawArgv.slice(1) : rawArgv;
  const [command, ...args] = argv;

  if (command === "-h" || command === "--help") {
    throw new HelpRequested();
  }
  if (command === undefined) {
    throw new UsageError(USAGE);
  }
  if (command === "secrets" || command === "state") {
    return parseAdminArgs(command, args, env);
  }

  let file: string | undefined;
  let optionArgs: string[];
  if (command === "deploy") {
    file = args[0];
    if (file === "-h" || file === "--help") {
      throw new HelpRequested();
    }
    if (file === undefined || file.startsWith("-")) {
      throw new UsageError(`missing <package.tgz>\n\n${USAGE}`);
    }
    optionArgs = args.slice(1);
  } else if (command === "redeploy") {
    optionArgs = args;
  } else {
    throw new UsageError(`unknown command: ${command}\n\n${USAGE}`);
  }

  let message: string | undefined = env.DEPLOY_MESSAGE;
  let host = env.DEPLOY_HOST;
  let user = env.DEPLOY_USER;
  let identity = env.DEPLOY_KEY;
  let port = parsePort(env.DEPLOY_PORT);
  let dryRun = false;

  for (let index = 0; index < optionArgs.length; index += 1) {
    const arg = optionArgs[index] ?? "";

    switch (arg) {
      case "--message":
        message = nextValue(optionArgs, ++index, "--message");
        break;
      case "--host":
        host = nextValue(optionArgs, ++index, "--host");
        break;
      case "--user":
        user = nextValue(optionArgs, ++index, "--user");
        break;
      case "--identity":
        identity = nextValue(optionArgs, ++index, "--identity");
        break;
      case "--port":
        port = parsePort(nextValue(optionArgs, ++index, "--port"));
        break;
      case "--dry-run":
        dryRun = true;
        break;
      case "-h":
      case "--help":
        throw new HelpRequested();
      default:
        if (arg.startsWith("-")) {
          throw new UsageError(`unknown option: ${arg}\n\n${USAGE}`);
        }
        throw new UsageError(`unexpected argument: ${arg}\n\n${USAGE}`);
    }
  }

  const target = splitUser(host);
  const resolvedUser = user ?? target.user ?? "deployer";
  if (target.host === undefined || target.host === "") {
    throw new UsageError("missing host: pass --host or set DEPLOY_HOST");
  }

  const common: CommonOptions = {
    ...(message === undefined ? {} : { message }),
    host: target.host,
    user: resolvedUser,
    ...(identity === undefined || identity === "" ? {} : { identity }),
    ...(port === undefined ? {} : { port }),
    dryRun,
  };

  return file === undefined ? common : { file, ...common };
}

function parseAdminArgs(tool: AdminTool, rawArgs: string[], env: NodeJS.ProcessEnv): AdminOptions {
  let host = env.DEPLOY_HOST;
  let user = env.DEPLOY_USER;
  let identity = envValue(env.DEPLOY_ADMIN_KEY) ?? envValue(env.DEPLOY_KEY);
  let port = parsePort(env.DEPLOY_PORT);
  let dryRun = false;
  const args: string[] = [];

  for (let index = 0; index < rawArgs.length; index += 1) {
    const arg = rawArgs[index] ?? "";
    switch (arg) {
      case "--host":
        host = nextValue(rawArgs, ++index, "--host");
        break;
      case "--user":
        user = nextValue(rawArgs, ++index, "--user");
        break;
      case "--identity":
        identity = nextValue(rawArgs, ++index, "--identity");
        break;
      case "--port":
        port = parsePort(nextValue(rawArgs, ++index, "--port"));
        break;
      case "--dry-run":
        dryRun = true;
        break;
      case "-h":
      case "--help":
        throw new HelpRequested();
      default:
        args.push(arg);
    }
  }

  const admin = tool === "secrets" ? parseSecretsArgs(args) : parseStateArgs(args);

  const target = splitUser(host);
  const resolvedUser = user ?? target.user ?? "deployer";
  if (target.host === undefined || target.host === "") {
    throw new UsageError("missing host: pass --host or set DEPLOY_HOST");
  }

  try {
    encodeAdminCommand(tool, admin.argv);
  } catch (error) {
    if (error instanceof AdminPayloadError) {
      throw new UsageError(error.message);
    }
    throw error;
  }

  const common: CommonOptions = {
    host: target.host,
    user: resolvedUser,
    ...(identity === undefined || identity === "" ? {} : { identity }),
    ...(port === undefined ? {} : { port }),
    dryRun,
  };
  return { admin, ...common };
}

function parseSecretsArgs(args: string[]): AdminCommand {
  const [command, ...rest] = args;
  if (command === undefined) {
    throw new UsageError(`missing secrets command\n\n${USAGE}`);
  }

  switch (command) {
    case "list": {
      const json = parseOptionalJson(rest, "deployer secrets list [--json]");
      return {
        tool: "secrets",
        argv: json ? ["list", "--json"] : ["list"],
      };
    }
    case "set":
    case "generate":
    case "delete": {
      if (rest.length !== 2 || !validName(rest[0]) || !validName(rest[1])) {
        throw new UsageError(`usage: deployer secrets ${command} <group> <name>\n\n${USAGE}`);
      }
      return {
        tool: "secrets",
        argv: [command, rest[0], rest[1]],
        ...(command === "set" ? { stdin: "stdin" as const } : {}),
      };
    }
    case "backup": {
      if (rest.length > 1 || (rest.length === 1 && !validPath(rest[0]))) {
        throw new UsageError(`usage: deployer secrets backup [file]\n\n${USAGE}`);
      }
      const file = rest[0];
      return {
        tool: "secrets",
        argv: ["backup"],
        ...(file === undefined ? {} : { outputFile: file }),
      };
    }
    case "restore": {
      if (rest.length !== 1 || rest[0] === undefined || rest[0] === "") {
        throw new UsageError(`usage: deployer secrets restore <file|->\n\n${USAGE}`);
      }
      const source = rest[0];
      if (source !== "-" && source.startsWith("-")) {
        throw new UsageError(`unknown option: ${source}\n\n${USAGE}`);
      }
      return {
        tool: "secrets",
        argv: ["restore", "-"],
        stdin: source === "-" ? "stdin" : { file: source },
      };
    }
    default:
      if (command.startsWith("-")) {
        throw new UsageError(`unknown option: ${command}\n\n${USAGE}`);
      }
      throw new UsageError(`unknown secrets command: ${command}\n\n${USAGE}`);
  }
}

function parseStateArgs(args: string[]): AdminCommand {
  const [group, command, ...rest] = args;
  if (group === undefined) {
    throw new UsageError(`missing state command\n\n${USAGE}`);
  }
  if (group === "backups") {
    if (command === undefined) {
      throw new UsageError(`missing backups command\n\n${USAGE}`);
    }
    switch (command) {
      case "list": {
        const json = parseOptionalJson(rest, "deployer state backups list [--json]");
        return {
          tool: "state",
          argv: json ? ["backups", "list", "--json"] : ["backups", "list"],
        };
      }
      case "show": {
        const service = rest[0];
        if (rest.length === 1 && validName(service)) {
          return { tool: "state", argv: ["backups", "show", service] };
        }
        if (rest.length === 2 && validName(service) && rest[1] === "--json") {
          return { tool: "state", argv: ["backups", "show", service, "--json"] };
        }
        throw new UsageError(`usage: deployer state backups show <service> [--json]\n\n${USAGE}`);
      }
      case "record-backup":
      case "record-restore": {
        const forwarded = parseStateRecordArgs(rest, command);
        return {
          tool: "state",
          argv: ["backups", command, ...forwarded],
        };
      }
      default:
        if (command.startsWith("-")) {
          throw new UsageError(`unknown option: ${command}\n\n${USAGE}`);
        }
        throw new UsageError(`unknown backups command: ${command}\n\n${USAGE}`);
    }
  }
  if (group === "schedule") {
    if (command === undefined) {
      throw new UsageError(`missing schedule command\n\n${USAGE}`);
    }
    switch (command) {
      case "show": {
        const json = parseOptionalJson(rest, "deployer state schedule show [--json]");
        return {
          tool: "state",
          argv: json ? ["schedule", "show", "--json"] : ["schedule", "show"],
        };
      }
      case "clear": {
        if (rest.length > 0) {
          throw invalidAdminArgs("usage: deployer state schedule clear", rest);
        }
        return { tool: "state", argv: ["schedule", "clear"] };
      }
      default:
        if (command.startsWith("-")) {
          throw new UsageError(`unknown option: ${command}\n\n${USAGE}`);
        }
        throw new UsageError(`unknown schedule command: ${command}\n\n${USAGE}`);
    }
  }
  if (group.startsWith("-")) {
    throw new UsageError(`unknown option: ${group}\n\n${USAGE}`);
  }
  throw new UsageError(`unknown state command: ${group}\n\n${USAGE}`);
}

function parseStateRecordArgs(args: string[], command: string): string[] {
  const service = args[0];
  if (!validName(service)) {
    throw new UsageError(
      `usage: deployer state backups ${command} <service> [options]\n\n${USAGE}`,
    );
  }
  const forwarded = [service];

  for (let index = 1; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    switch (arg) {
      case "--at":
      case "--label":
      case "--reference": {
        const value = nextValue(args, ++index, arg);
        forwarded.push(arg, value);
        break;
      }
      case "--meta": {
        const value = nextValue(args, ++index, "--meta");
        const equals = value.indexOf("=");
        if (equals <= 0) {
          throw new UsageError("--meta expects <name=value> with a non-empty name");
        }
        forwarded.push("--meta", value);
        break;
      }
      default:
        if (arg.startsWith("-")) {
          throw new UsageError(`unknown option: ${arg}\n\n${USAGE}`);
        }
        throw new UsageError(`unexpected argument: ${arg}\n\n${USAGE}`);
    }
  }

  return forwarded;
}

function parseOptionalJson(rest: string[], usage: string): boolean {
  if (rest.length === 0) return false;
  if (rest.length === 1 && rest[0] === "--json") return true;
  throw invalidAdminArgs(`usage: ${usage}`, rest);
}

function invalidAdminArgs(usage: string, rest: string[]): UsageError {
  const unknown = rest.find((arg) => arg.startsWith("-"));
  if (unknown !== undefined) {
    return new UsageError(`unknown option: ${unknown}\n\n${USAGE}`);
  }
  return new UsageError(`${usage}\n\n${USAGE}`);
}

function validName(value: string | undefined): value is string {
  return value !== undefined && value !== "" && !value.startsWith("-");
}

function validPath(value: string | undefined): value is string {
  return value !== undefined && value !== "" && !value.startsWith("-");
}

function envValue(value: string | undefined): string | undefined {
  return value === undefined || value === "" ? undefined : value;
}

/**
 * The deploy message travels inside the SSH command, which the server only
 * accepts as `deploy <message>` or `redeploy <message>` with a conservative
 * character set.
 */
export function sanitizeMessage(raw: string, fallback = "manual deploy"): string {
  const cleaned = raw
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[^A-Za-z0-9 @._:/()#-]+/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 140);

  return cleaned === "" ? fallback : cleaned;
}

function nextValue(args: string[], index: number, flag: string): string {
  const value = args[index];
  if (value === undefined || value.startsWith("--")) {
    throw new UsageError(`${flag} needs a value`);
  }

  return value;
}

function splitUser(host: string | undefined): { host?: string; user?: string } {
  if (host === undefined) return {};
  const at = host.lastIndexOf("@");
  if (at === -1) return { host };

  return { host: host.slice(at + 1), user: host.slice(0, at) };
}

function parsePort(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;

  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new UsageError(`invalid ssh port: ${raw}`);
  }

  return port;
}
