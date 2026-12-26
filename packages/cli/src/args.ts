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

export const DEFAULT_CONTROLLER_IMAGE = "ghcr.io/etienne-dldc/deployer:latest";
export const DEFAULT_RUNNER_IMAGE = "ghcr.io/etienne-dldc/deployer-runner-base:latest";

/** Options parsed from the command line and environment for `bootstrap`. */
export interface BootstrapOptions {
  host: string;
  user: string;
  identity?: string;
  port?: number;
  deployKey?: string;
  adminKey?: string;
  controllerImage: string;
  runnerImage: string;
  deployUser: string;
  dataDir?: string;
  envName?: string;
  envKind?: string;
  envColor?: string;
  logMaxSize?: string;
  logMaxFiles?: string;
  storageRoots?: string;
  swarmAdvertiseAddr?: string;
  skipPull: boolean;
}

export interface BootstrapCommand extends Partial<CommonOptions> {
  bootstrap: BootstrapOptions;
}

export type CliOptions = DeployOptions | RedeployOptions | AdminOptions | BootstrapCommand;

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
  deployer bootstrap --host <host> [options]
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
\`bootstrap\` prepares a fresh Linux host from this machine over SSH: it creates
or reuses the deploy and admin SSH key pairs, checks SSH access and server
prerequisites, copies only the public keys to a temporary directory, streams the
server bootstrap payload, removes the temporary directory, and prints CI/secrets
setup instructions. The root/admin SSH login key is never copied or installed.
\`secrets\` and \`state\` run the containerized admin CLIs over SSH and require an
admin key. \`secrets set\` streams stdin; \`secrets restore\` reads a local file
(or stdin for "-") and streams it; \`secrets backup [file]\` prints to stdout or
writes the local file on success (mode 0600).

options:
  --message <text>    message recorded in the deploy history
                      (redeploy default: manual redeploy)
  --host <host>       host running the controller (or DEPLOY_HOST); for bootstrap
                      the SSH host, optionally user@host
  --user <user>       ssh user (deploy/redeploy/admin default: deployer, or
                      DEPLOY_USER; bootstrap default: root, or the user@ in host;
                      DEPLOY_USER does not affect bootstrap)
  --identity <path>   ssh private key (deploy/redeploy: DEPLOY_KEY; secrets/state:
                      DEPLOY_ADMIN_KEY, then DEPLOY_KEY, else ssh config;
                      bootstrap: root/admin SSH login key, default ssh config/agent)
  --port <port>       ssh port (default: 22, or DEPLOY_PORT)
  --dry-run           print the command instead of sending
  --deploy-key <path> bootstrap deploy key path (default: ~/.ssh/deployer, or
                      DEPLOY_KEY if set); created if missing, never overwritten
  --admin-key <path>  bootstrap admin key path (default: ~/.ssh/deployer-admin, or
                      DEPLOY_ADMIN_KEY if set); created if missing, never overwritten
  --controller-image <image>
                      bootstrap controller image (default:
                      ghcr.io/etienne-dldc/deployer:latest, or
                      DEPLOYER_CONTROLLER_IMAGE)
  --runner-image <image>
                      bootstrap runner image (default:
                      ghcr.io/etienne-dldc/deployer-runner-base:latest, or
                      DEPLOYER_RUNNER_IMAGE)
  --deploy-user <name> bootstrap SSH deploy user created on the host (default:
                      deployer, or DEPLOYER_USER)
  --data-dir <path>   bootstrap controller data dir (default: /root/deployer-data,
                      or DEPLOYER_DATA_DIR)
  --env-name <name>   bootstrap environment display name, up to 32 chars (or
                      DEPLOYER_ENV_NAME)
  --env-kind <kind>   bootstrap environment kind: development, staging,
                      production or custom (or DEPLOYER_ENV_KIND)
  --env-color <color> bootstrap environment color: red, amber, blue, green,
                      gray, purple or #rrggbb (or DEPLOYER_ENV_COLOR)
  --log-max-size <size> bootstrap max Docker json-file log size (default: 10m, or
                      DEPLOYER_LOG_MAX_SIZE)
  --log-max-files <n> bootstrap max rotated Docker json-file logs (default: 3, or
                      DEPLOYER_LOG_MAX_FILES)
  --storage-roots <paths> bootstrap allowed ctx.storage roots (or
                      DEPLOYER_STORAGE_ROOTS)
  --swarm-advertise-addr <addr> bootstrap docker swarm init advertise address (or
                      DEPLOYER_SWARM_ADVERTISE_ADDR)
  --skip-pull         bootstrap uses local images instead of pulling (or
                      DEPLOYER_SKIP_PULL=1)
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
  if (command === "bootstrap") {
    return { bootstrap: parseBootstrapArgs(args, env) };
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

function parseBootstrapArgs(rawArgs: string[], env: NodeJS.ProcessEnv): BootstrapOptions {
  let host = env.DEPLOY_HOST;
  let userFlag: string | undefined;
  let identity: string | undefined;
  let port = parsePort(env.DEPLOY_PORT);
  let deployKey = envValue(env.DEPLOY_KEY);
  let adminKey = envValue(env.DEPLOY_ADMIN_KEY);
  let controllerImage = envValue(env.DEPLOYER_CONTROLLER_IMAGE) ?? DEFAULT_CONTROLLER_IMAGE;
  let runnerImage = envValue(env.DEPLOYER_RUNNER_IMAGE) ?? DEFAULT_RUNNER_IMAGE;
  let deployUser = envValue(env.DEPLOYER_USER) ?? "deployer";
  let dataDir = envValue(env.DEPLOYER_DATA_DIR);
  let envName = envValue(env.DEPLOYER_ENV_NAME);
  let envKind = envValue(env.DEPLOYER_ENV_KIND);
  let envColor = envValue(env.DEPLOYER_ENV_COLOR);
  let logMaxSize = envValue(env.DEPLOYER_LOG_MAX_SIZE);
  let logMaxFiles = envValue(env.DEPLOYER_LOG_MAX_FILES);
  let storageRoots = envValue(env.DEPLOYER_STORAGE_ROOTS);
  let swarmAdvertiseAddr = envValue(env.DEPLOYER_SWARM_ADVERTISE_ADDR);
  let skipPull = env.DEPLOYER_SKIP_PULL === "1";

  for (let index = 0; index < rawArgs.length; index += 1) {
    const arg = rawArgs[index] ?? "";
    switch (arg) {
      case "--host":
        host = nextBootstrapValue(rawArgs, ++index, "--host");
        break;
      case "--user":
        userFlag = nextBootstrapValue(rawArgs, ++index, "--user");
        break;
      case "--identity":
        identity = nextBootstrapValue(rawArgs, ++index, "--identity");
        break;
      case "--port":
        port = parsePort(nextBootstrapValue(rawArgs, ++index, "--port"));
        break;
      case "--deploy-key":
        deployKey = nextBootstrapValue(rawArgs, ++index, "--deploy-key");
        break;
      case "--admin-key":
        adminKey = nextBootstrapValue(rawArgs, ++index, "--admin-key");
        break;
      case "--controller-image":
        controllerImage = nextBootstrapValue(rawArgs, ++index, "--controller-image");
        break;
      case "--runner-image":
        runnerImage = nextBootstrapValue(rawArgs, ++index, "--runner-image");
        break;
      case "--deploy-user":
        deployUser = nextBootstrapValue(rawArgs, ++index, "--deploy-user");
        break;
      case "--data-dir":
        dataDir = nextBootstrapValue(rawArgs, ++index, "--data-dir");
        break;
      case "--env-name":
        envName = nextBootstrapValue(rawArgs, ++index, "--env-name");
        break;
      case "--env-kind":
        envKind = nextBootstrapValue(rawArgs, ++index, "--env-kind");
        break;
      case "--env-color":
        envColor = nextBootstrapValue(rawArgs, ++index, "--env-color");
        break;
      case "--log-max-size":
        logMaxSize = nextBootstrapValue(rawArgs, ++index, "--log-max-size");
        break;
      case "--log-max-files":
        logMaxFiles = nextBootstrapValue(rawArgs, ++index, "--log-max-files");
        break;
      case "--storage-roots":
        storageRoots = nextBootstrapValue(rawArgs, ++index, "--storage-roots");
        break;
      case "--swarm-advertise-addr":
        swarmAdvertiseAddr = nextBootstrapValue(rawArgs, ++index, "--swarm-advertise-addr");
        break;
      case "--skip-pull":
        skipPull = true;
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
  if (target.host === undefined || target.host === "") {
    throw new UsageError("missing host: pass --host or set DEPLOY_HOST");
  }
  const resolvedUser = userFlag ?? target.user ?? "root";
  if (resolvedUser.trim() === "") {
    throw new UsageError("invalid ssh user: cannot be empty");
  }
  if (controllerImage.trim() === "") {
    throw new UsageError("--controller-image cannot be empty");
  }
  if (runnerImage.trim() === "") {
    throw new UsageError("--runner-image cannot be empty");
  }
  if (deployUser.trim() === "") {
    throw new UsageError("--deploy-user cannot be empty");
  }
  const normalizedEnvName = parseBootstrapEnvName(envName);
  const normalizedEnvKind = parseBootstrapEnvKind(envKind);
  const normalizedEnvColor = parseBootstrapEnvColor(envColor);

  return {
    host: target.host,
    user: resolvedUser,
    ...(identity === undefined || identity === "" ? {} : { identity }),
    ...(port === undefined ? {} : { port }),
    ...(deployKey === undefined || deployKey === "" ? {} : { deployKey }),
    ...(adminKey === undefined || adminKey === "" ? {} : { adminKey }),
    controllerImage,
    runnerImage,
    deployUser,
    ...(dataDir === undefined ? {} : { dataDir }),
    ...(normalizedEnvName === undefined ? {} : { envName: normalizedEnvName }),
    ...(normalizedEnvKind === undefined ? {} : { envKind: normalizedEnvKind }),
    ...(normalizedEnvColor === undefined ? {} : { envColor: normalizedEnvColor }),
    ...(logMaxSize === undefined ? {} : { logMaxSize }),
    ...(logMaxFiles === undefined ? {} : { logMaxFiles }),
    ...(storageRoots === undefined ? {} : { storageRoots }),
    ...(swarmAdvertiseAddr === undefined ? {} : { swarmAdvertiseAddr }),
    skipPull,
  };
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

const BOOTSTRAP_ENV_NAME_MAX_LENGTH = 32;
const BOOTSTRAP_ENV_KINDS = new Set(["development", "staging", "production", "custom"]);
const BOOTSTRAP_ENV_COLORS = new Set(["red", "amber", "blue", "green", "gray", "purple"]);

function parseBootstrapEnvName(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  if (hasControlCharacters(raw)) {
    throw new UsageError(
      `Invalid DEPLOYER_ENV_NAME=${JSON.stringify(raw)}: name must not contain control characters`,
    );
  }
  const name = raw.trim().replace(/\s+/g, " ");
  if (name === "") return undefined;
  if (Array.from(name).length > BOOTSTRAP_ENV_NAME_MAX_LENGTH) {
    throw new UsageError(
      `Invalid DEPLOYER_ENV_NAME=${JSON.stringify(raw)}: name must be at most ${String(BOOTSTRAP_ENV_NAME_MAX_LENGTH)} characters`,
    );
  }
  return name;
}

function hasControlCharacters(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function parseBootstrapEnvKind(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const kind = raw.trim().toLowerCase();
  if (kind === "") return undefined;
  if (!BOOTSTRAP_ENV_KINDS.has(kind)) {
    throw new UsageError(
      `Invalid DEPLOYER_ENV_KIND=${JSON.stringify(raw)}: expected development, staging, production, or custom`,
    );
  }
  return kind;
}

function parseBootstrapEnvColor(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const color = raw.trim().toLowerCase();
  if (color === "") return undefined;
  if (!BOOTSTRAP_ENV_COLORS.has(color) && !/^#[0-9a-f]{6}$/.test(color)) {
    throw new UsageError(
      `Invalid DEPLOYER_ENV_COLOR=${JSON.stringify(raw)}: expected red, amber, blue, green, gray, purple, or #rrggbb`,
    );
  }
  return color;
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

function nextBootstrapValue(args: string[], index: number, flag: string): string {
  const value = nextValue(args, index, flag);
  if (value === "") {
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
