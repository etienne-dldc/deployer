#!/usr/bin/env node
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import {
  readFile as fsReadFile,
  rename as fsRename,
  unlink as fsUnlink,
  writeFile as fsWriteFile,
} from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  InvalidPackageError,
  describePackage,
  readDeployPackage,
  type DeployPackage,
} from "@dldc/deployer-artifact";
import { encodeAdminCommand } from "./admin.ts";
import {
  HelpRequested,
  UsageError,
  parseArgs,
  sanitizeMessage,
  type AdminOptions,
  type CliOptions,
} from "./args.ts";
import { runBootstrap } from "./bootstrap.ts";
import { sshAdminArgs, sshArgs } from "./ssh.ts";

export interface SshChild {
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "close", listener: (code: number | null) => void): unknown;
  stdin: {
    on(event: "error", listener: (error: Error) => void): unknown;
    end(data?: Uint8Array): unknown;
  } | null;
  stdout?: {
    on(event: "data", listener: (chunk: Uint8Array | string) => void): unknown;
  } | null;
}

export type SpawnSsh = (
  command: string,
  args: string[],
  options: { stdio: ("pipe" | "ignore" | "inherit")[] },
) => SshChild;

export interface CliDependencies {
  readFile?: (path: string) => Promise<Uint8Array>;
  writeFile?: (
    path: string,
    data: Uint8Array,
    options?: { mode?: number; flag?: string },
  ) => Promise<void>;
  rename?: (oldPath: string, newPath: string) => Promise<void>;
  unlink?: (path: string) => Promise<void>;
  fileExists?: (path: string) => Promise<boolean>;
  mkdir?: (path: string, options?: { recursive?: boolean; mode?: number }) => Promise<unknown>;
  prompt?: (question: string, defaultValue: string) => Promise<string>;
  homeDir?: string;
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
 * stored package again. `bootstrap` prepares a fresh Linux host over SSH from
 * this machine (local keys, prerequisite checks, streaming the remote bootstrap
 * payload, cleanup, next-step instructions). `secrets`/`state` run the
 * containerized admin CLIs over SSH using a separately authorized admin key.
 * Building, bundling and packing belong to the deploy repository; this process
 * never installs anything locally besides SSH key generation via ssh-keygen.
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

  if ("bootstrap" in options) {
    return runBootstrap(options.bootstrap, env, {
      spawn: spawnSsh,
      readFile,
      stdinIsTTY: dependencies.stdinIsTTY ?? Boolean(process.stdin.isTTY),
      outLog: logOut,
      errorLog: logError,
      ...(dependencies.writeFile === undefined ? {} : { writeFile: dependencies.writeFile }),
      ...(dependencies.fileExists === undefined ? {} : { fileExists: dependencies.fileExists }),
      ...(dependencies.mkdir === undefined ? {} : { mkdir: dependencies.mkdir }),
      ...(dependencies.prompt === undefined ? {} : { prompt: dependencies.prompt }),
      ...(dependencies.homeDir === undefined ? {} : { homeDir: dependencies.homeDir }),
    });
  }

  if ("admin" in options) {
    return runAdmin(options, dependencies, readFile, spawnSsh, logError);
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

async function runAdmin(
  options: AdminOptions,
  dependencies: CliDependencies,
  readFile: (path: string) => Promise<Uint8Array>,
  spawnSsh: SpawnSsh,
  logError: (message: string) => void,
): Promise<number> {
  const admin = options.admin;
  let remoteCommand: string;
  try {
    remoteCommand = encodeAdminCommand(admin.tool, admin.argv);
  } catch (error) {
    logError(errorMessage(error));
    return 1;
  }

  const ssh = sshAdminArgs({
    host: options.host,
    user: options.user,
    ...(options.identity === undefined ? {} : { identity: options.identity }),
    ...(options.port === undefined ? {} : { port: options.port }),
    remoteCommand,
    batch: !(dependencies.stdinIsTTY ?? process.stdin.isTTY),
  });

  logError(`target ${options.user}@${options.host} (${admin.tool})`);

  if (options.dryRun) {
    let suffix = "";
    if (admin.outputFile !== undefined) suffix += ` > ${admin.outputFile}`;
    if (admin.stdin === "stdin") suffix += " < stdin";
    else if (typeof admin.stdin === "object") suffix += ` < ${admin.stdin.file}`;
    logError(`ssh ${ssh.join(" ")}${suffix}`);
    return 0;
  }

  let input: Uint8Array | undefined;
  if (typeof admin.stdin === "object") {
    try {
      input = await readFile(admin.stdin.file);
    } catch (error) {
      logError(`cannot read ${admin.stdin.file}: ${errorMessage(error)}`);
      return 1;
    }
  }

  const outputFile = admin.outputFile;
  const capture = outputFile !== undefined;
  let stdio: ("pipe" | "ignore" | "inherit")[];
  if (capture) {
    stdio = ["ignore", "pipe", "inherit"];
  } else if (admin.stdin === "stdin") {
    stdio = ["inherit", "inherit", "inherit"];
  } else if (typeof admin.stdin === "object") {
    stdio = ["pipe", "inherit", "inherit"];
  } else {
    stdio = ["ignore", "inherit", "inherit"];
  }

  const result = await runAdminTransport(ssh, stdio, input, capture, spawnSsh, logError);
  if (!capture || result.code !== 0 || outputFile === undefined) {
    return result.code;
  }

  return await writeLocalFile(outputFile, result.stdout, dependencies, logError);
}

function runAdminTransport(
  args: string[],
  stdio: ("pipe" | "ignore" | "inherit")[],
  input: Uint8Array | undefined,
  capture: boolean,
  spawnSsh: SpawnSsh,
  logError: (message: string) => void,
): Promise<{ code: number; stdout: Uint8Array }> {
  return new Promise((resolve) => {
    let child: SshChild;
    try {
      child = spawnSsh("ssh", args, { stdio });
    } catch (error) {
      logError(`cannot run ssh: ${errorMessage(error)}`);
      resolve({ code: 1, stdout: new Uint8Array() });
      return;
    }

    const chunks: Uint8Array[] = [];
    let settled = false;
    const finish = (code: number): void => {
      if (settled) return;
      settled = true;
      resolve({
        code,
        stdout: chunks.length === 0 ? new Uint8Array() : Buffer.concat(chunks),
      });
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

    if (capture && child.stdout !== null && child.stdout !== undefined) {
      child.stdout.on("data", (chunk) => {
        chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk));
      });
    }

    if (input !== undefined && child.stdin !== null) {
      child.stdin.on("error", () => {
        // ssh exiting early is reported by the close handler.
      });
      child.stdin.end(input);
    }
  });
}

async function writeLocalFile(
  path: string,
  data: Uint8Array,
  dependencies: CliDependencies,
  logError: (message: string) => void,
): Promise<number> {
  const writeFile = dependencies.writeFile ?? fsWriteFile;
  const rename = dependencies.rename ?? fsRename;
  const unlink = dependencies.unlink ?? fsUnlink;
  const temp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;

  try {
    await writeFile(temp, data, { mode: 0o600, flag: "wx" });
    await rename(temp, path);
    return 0;
  } catch (error) {
    try {
      await unlink(temp);
    } catch {
      // The temp file may not have been created.
    }
    logError(`cannot write ${path}: ${errorMessage(error)}`);
    return 1;
  }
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
