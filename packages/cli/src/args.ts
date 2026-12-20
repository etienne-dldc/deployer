/** Options shared by the deploy and redeploy commands. */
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

export type CliOptions = DeployOptions | RedeployOptions;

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

\`deploy\` sends the .tgz produced by \`npm pack\` (or \`pnpm pack\`) after the
package is built. Building and packing belong to the deploy repository.
\`redeploy\` sends no package: it asks the controller to apply the last stored
package again without a build.

options:
  --message <text>    message recorded in the deploy history
                      (redeploy default: manual redeploy)
  --host <host>       host running the controller (or DEPLOY_HOST)
  --user <user>       ssh user (default: deployer, or DEPLOY_USER)
  --identity <path>   ssh private key (default: DEPLOY_KEY, else ssh config)
  --port <port>       ssh port (default: 22)
  --dry-run           print the command instead of sending
  -h, --help          show this message`;

/**
 * Parse `deploy <file> [options]` or `redeploy [options]`.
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
