export type SshCommand = "deploy" | "redeploy";

export interface SshOptions {
  host: string;
  user: string;
  identity?: string;
  port?: number;
  message: string;
  /** Remote forced-command action; defaults to deploy. */
  command?: SshCommand;
  /** Alias for `command`. */
  action?: SshCommand;
  /** Fail instead of prompting, for CI. */
  batch: boolean;
}

export interface SshAdminOptions {
  host: string;
  user: string;
  identity?: string;
  port?: number;
  /** Already validated and encoded forced command (for example `secrets <payload>`). */
  remoteCommand: string;
  /** Fail instead of prompting, for CI. */
  batch: boolean;
}

export interface SshConnectionOptions {
  host: string;
  user: string;
  identity?: string;
  port?: number;
  batch: boolean;
}

export interface SshRemoteOptions extends SshConnectionOptions {
  /** Remote command passed verbatim as a single ssh argument. */
  remoteCommand: string;
}

/** Build the ssh argument list for an arbitrary remote command. */
export function sshRemoteArgs(options: SshRemoteOptions): string[] {
  return [...sshConnectionArgs(options), `${options.user}@${options.host}`, options.remoteCommand];
}

/**
 * Build the `ssh` argument list for a deploy or redeploy.
 *
 * The remote command is always `<command> <message>`: the server's key is
 * restricted to a forced command, and the message charset is enforced by the
 * CLI (`sanitizeMessage`) to match the server's parser.
 */
export function sshArgs(options: SshOptions): string[] {
  const command = options.command ?? options.action ?? "deploy";
  return [
    ...sshConnectionArgs(options),
    `${options.user}@${options.host}`,
    `${command} ${options.message}`,
  ];
}

/**
 * Build the `ssh` argument list for an encoded admin command.
 *
 * The caller passes the already validated `secrets <payload>` or
 * `state <payload>` string; sshd forwards it as `SSH_ORIGINAL_COMMAND` to the
 * containerized `deployer-admin` forced command.
 */
export function sshAdminArgs(options: SshAdminOptions): string[] {
  return [...sshConnectionArgs(options), `${options.user}@${options.host}`, options.remoteCommand];
}

function sshConnectionArgs(options: SshConnectionOptions): string[] {
  const args = ["-T", "-o", "StrictHostKeyChecking=accept-new"];

  if (options.batch) args.push("-o", "BatchMode=yes");
  if (options.port !== undefined) args.push("-p", String(options.port));
  if (options.identity !== undefined) args.push("-i", options.identity, "-o", "IdentitiesOnly=yes");

  return args;
}
