#!/usr/bin/env node
import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { readFile as fsReadFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  InvalidPackageError,
  describePackage,
  readDeployPackage,
  type DeployPackage,
} from "@dldc/deployer-artifact";
import { HelpRequested, UsageError, parseArgs, sanitizeMessage, type CliOptions } from "./args.ts";
import { sshArgs } from "./ssh.ts";

export interface SshChild {
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "close", listener: (code: number | null) => void): unknown;
  stdin: {
    on(event: "error", listener: (error: Error) => void): unknown;
    end(data?: Uint8Array): unknown;
  } | null;
}

export type SpawnSsh = (
  command: string,
  args: string[],
  options: { stdio: ("pipe" | "ignore" | "inherit")[] },
) => SshChild;

export interface CliDependencies {
  readFile?: (path: string) => Promise<Uint8Array>;
  spawn?: SpawnSsh;
  stdinIsTTY?: boolean | undefined;
  errorLog?: (message: string) => void;
  outLog?: (message: string) => void;
}

/**
 * The deploy client.
 *
 * `deploy` validates an already-built package and streams it to the controller
 * over SSH. `redeploy` sends no file and asks the controller to apply the last
 * stored package again. Building, bundling and packing belong to the deploy
 * repository; this process never installs anything.
 */
export async function main(
  argv: string[],
  env: NodeJS.ProcessEnv,
  dependencies: CliDependencies = {},
): Promise<number> {
  const logError = dependencies.errorLog ?? ((message: string) => console.error(message));
  const logOut = dependencies.outLog ?? ((message: string) => console.log(message));
  const readFile = dependencies.readFile ?? fsReadFile;
  const spawnSsh = dependencies.spawn ?? (spawn as unknown as SpawnSsh);

  let options: CliOptions;
  try {
    options = parseArgs(argv, env);
  } catch (error) {
    if (error instanceof HelpRequested) {
      logOut(error.message);
      return 0;
    }
    if (error instanceof UsageError) {
      logError(error.message);
      return 2;
    }
    throw error;
  }

  let data: Uint8Array | undefined;
  let pkg: DeployPackage | undefined;
  let defaultMessage: string;
  let fallbackMessage: string;

  if ("file" in options) {
    const file = options.file;
    try {
      data = await readFile(file);
    } catch (error) {
      logError(`cannot read ${file}: ${errorMessage(error)}`);
      return 1;
    }

    try {
      pkg = readDeployPackage(data);
    } catch (error) {
      if (error instanceof InvalidPackageError) {
        logError(`invalid package: ${error.message}`);
        return 1;
      }
      throw error;
    }

    defaultMessage = `${pkg.manifest.name}@${pkg.manifest.version}`;
    fallbackMessage = "manual deploy";
  } else {
    defaultMessage = "manual redeploy";
    fallbackMessage = "manual redeploy";
  }

  const message = sanitizeMessage(options.message ?? defaultMessage, fallbackMessage);
  const ssh = sshArgs({
    host: options.host,
    user: options.user,
    ...(options.identity === undefined ? {} : { identity: options.identity }),
    ...(options.port === undefined ? {} : { port: options.port }),
    message,
    command: "file" in options ? "deploy" : "redeploy",
    batch: !(dependencies.stdinIsTTY ?? process.stdin.isTTY),
  });

  if (pkg !== undefined) {
    logError(`package ${describePackage(pkg)}`);
  }
  logError(`target ${options.user}@${options.host} (${message})`);

  if (options.dryRun) {
    if ("file" in options) {
      logError(`ssh ${ssh.join(" ")} < ${options.file}`);
    } else {
      logError(`ssh ${ssh.join(" ")}`);
    }
    return 0;
  }

  return ship(ssh, data, spawnSsh, logError);
}

function ship(
  args: string[],
  data: Uint8Array | undefined,
  spawnSsh: SpawnSsh,
  logError: (message: string) => void,
): Promise<number> {
  return new Promise((resolve) => {
    let child: SshChild;
    try {
      child = spawnSsh("ssh", args, {
        stdio:
          data === undefined ? ["ignore", "inherit", "inherit"] : ["pipe", "inherit", "inherit"],
      });
    } catch (error) {
      logError(`cannot run ssh: ${errorMessage(error)}`);
      resolve(1);
      return;
    }

    let settled = false;
    const finish = (code: number): void => {
      if (settled) return;
      settled = true;
      resolve(code);
    };

    child.on("error", (error) => {
      logError(`cannot run ssh: ${error.message}`);
      finish(1);
    });

    child.on("close", (code) => {
      if (code === 255) {
        logError(
          "ssh connection failed (host unreachable, or the key is not accepted by the server)",
        );
        finish(1);
        return;
      }
      finish(code ?? 1);
    });

    if (data !== undefined && child.stdin !== null) {
      child.stdin.on("error", () => {
        // ssh exiting early is reported by the close handler.
      });
      child.stdin.end(data);
    }
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  process.exitCode = await main(process.argv.slice(2), process.env);
}
