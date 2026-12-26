import { mkdir as fsMkdir, stat as fsStat, writeFile as fsWriteFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import type { BootstrapOptions } from "./args.ts";
import type { SshChild, SpawnSsh } from "./main.ts";
import { sshRemoteArgs } from "./ssh.ts";

export interface BootstrapDependencies {
  spawn: SpawnSsh;
  readFile: (path: string) => Promise<Uint8Array>;
  writeFile?: (
    path: string,
    data: Uint8Array,
    options?: { mode?: number; flag?: string },
  ) => Promise<void>;
  fileExists?: (path: string) => Promise<boolean>;
  mkdir?: (path: string, options?: { recursive?: boolean; mode?: number }) => Promise<unknown>;
  prompt?: (question: string, defaultValue: string) => Promise<string>;
  homeDir?: string;
  stdinIsTTY: boolean;
  outLog: (message: string) => void;
  errorLog: (message: string) => void;
}

interface LocalKey {
  privatePath: string;
  publicPath: string;
  publicKey: string;
}

interface SshConnection {
  host: string;
  user: string;
  identity?: string;
  port?: number;
  batch: boolean;
}

interface ProcessResult {
  code: number;
  stdout: Uint8Array;
  spawnError?: string;
}

export interface RemoteProbe {
  os: string;
  uid: string;
  sudoN: boolean;
  sudo: boolean;
  visudo: boolean;
  dockerInstalled: boolean;
  dockerDaemon: boolean;
  curl: boolean;
}

class BootstrapError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BootstrapError";
  }
}

const PUBLIC_KEY_PATTERN =
  /^(ssh-[A-Za-z0-9-]+|ecdsa-sha2-[A-Za-z0-9-]+|sk-[A-Za-z0-9@.-]+)[ \t]+[A-Za-z0-9+/=]+([ \t].*)?$/;

const PROBE_SCRIPT = String.raw`os="$(uname -s 2>/dev/null || printf '%s' unknown)"
uid="$(id -u 2>/dev/null || printf '%s' unknown)"
sudo_bin="$(command -v sudo 2>/dev/null || true)"
sudo=0
[ -n "$sudo_bin" ] && sudo=1
sudo_n=0
if [ "$uid" = "0" ]; then
  sudo_n=1
elif [ "$sudo" = "1" ] && sudo -n true >/dev/null 2>&1; then
  sudo_n=1
fi
docker_bin="$(command -v docker 2>/dev/null || true)"
docker_installed=0
[ -n "$docker_bin" ] && docker_installed=1
docker_daemon=0
if [ "$docker_installed" = "1" ]; then
  if [ "$uid" = "0" ]; then
    docker info >/dev/null 2>&1 && docker_daemon=1
  elif [ "$sudo_n" = "1" ]; then
    sudo -n "$docker_bin" info >/dev/null 2>&1 && docker_daemon=1
  fi
fi
curl_bin="$(command -v curl 2>/dev/null || true)"
curl=0
[ -n "$curl_bin" ] && curl=1
visudo_bin="$(command -v visudo 2>/dev/null || true)"
if [ -z "$visudo_bin" ] && [ -x /usr/sbin/visudo ]; then
  visudo_bin="/usr/sbin/visudo"
fi
visudo=0
[ -n "$visudo_bin" ] && visudo=1
printf 'DEPLOYER_PROBE os=%s\n' "$os"
printf 'DEPLOYER_PROBE uid=%s\n' "$uid"
printf 'DEPLOYER_PROBE sudo_n=%s\n' "$sudo_n"
printf 'DEPLOYER_PROBE sudo=%s\n' "$sudo"
printf 'DEPLOYER_PROBE visudo=%s\n' "$visudo"
printf 'DEPLOYER_PROBE docker_installed=%s\n' "$docker_installed"
printf 'DEPLOYER_PROBE docker_daemon=%s\n' "$docker_daemon"
printf 'DEPLOYER_PROBE curl=%s\n' "$curl"
exit 0
`;

const CREATE_TEMP_COMMAND =
  'sh -c \'umask 077; dir=$(mktemp -d "${TMPDIR:-/tmp}/deployer-bootstrap.XXXXXX") || exit 1; chmod 700 "$dir" || exit 1; printf "%s\\n" "$dir"\'';

export async function runBootstrap(
  options: BootstrapOptions,
  env: NodeJS.ProcessEnv,
  dependencies: BootstrapDependencies,
): Promise<number> {
  const writeFile = dependencies.writeFile ?? fsWriteFile;
  const fileExists = dependencies.fileExists ?? defaultFileExists;
  const mkdir = dependencies.mkdir ?? fsMkdir;
  const prompt = dependencies.prompt ?? defaultPrompt;
  const home = dependencies.homeDir ?? envNonEmpty(env.HOME) ?? homedir();

  try {
    dependencies.outLog(`[1/5] Preparing local SSH keys and reading bootstrap payload...`);
    const keys = await prepareLocalKeys(options, home, {
      ...dependencies,
      writeFile,
      fileExists,
      mkdir,
      prompt,
    });
    const payload = await loadPayload(dependencies.readFile);

    const connection: SshConnection = {
      host: options.host,
      user: options.user,
      ...(options.identity === undefined ? {} : { identity: options.identity }),
      ...(options.port === undefined ? {} : { port: options.port }),
      batch: !dependencies.stdinIsTTY,
    };

    dependencies.outLog(`[2/5] Testing SSH connection to ${connection.user}@${connection.host}...`);
    const connectionCode = await testConnection(connection, dependencies);
    if (connectionCode !== 0) return connectionCode;
    dependencies.outLog(`SSH connection established.`);

    dependencies.outLog(`[3/5] Checking server prerequisites...`);
    const probe = await probePrerequisites(connection, dependencies);
    if (typeof probe === "number") return probe;
    const failures = evaluatePrerequisites(probe, options.user, options.host);
    if (failures.length > 0) {
      for (const failure of failures) dependencies.errorLog(`error: ${failure}`);
      return 1;
    }
    const useSudo = probe.uid !== "0";
    if (useSudo) {
      dependencies.outLog(
        `Login user ${options.user} is not root; remote bootstrap will run with sudo -n (passwordless sudo verified).`,
      );
    }

    dependencies.outLog(
      `[4/5] Copying public SSH keys to a temporary directory on ${connection.user}@${connection.host}...`,
    );
    const tempDir = await createRemoteTempDir(connection, dependencies);

    let exitCode = 1;
    try {
      const copyCode = await copyPublicKeys(connection, tempDir, keys, dependencies);
      if (copyCode !== 0) return copyCode;

      dependencies.outLog(`[5/5] Streaming bootstrap payload to ${connection.host}...`);
      exitCode = await streamPayload(
        connection,
        useSudo,
        tempDir,
        options,
        payload,
        env,
        dependencies,
      );
    } finally {
      await cleanupRemoteTempDir(connection, tempDir, dependencies);
    }

    if (exitCode === 0) {
      printNextSteps(options, keys, dependencies);
    }
    return exitCode;
  } catch (error) {
    if (error instanceof BootstrapError) {
      dependencies.errorLog(`error: ${error.message}`);
      return 1;
    }
    throw error;
  }
}

export function shellQuote(value: string): string {
  if (value === "") return "''";
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function evaluatePrerequisites(
  probe: RemoteProbe,
  loginUser: string,
  host: string,
): string[] {
  const failures: string[] = [];
  if (probe.os !== "Linux") {
    failures.push(
      `remote host ${host} must run Linux (detected ${probe.os === "" ? "unknown" : probe.os}).`,
    );
  }
  if (probe.uid !== "0" && !probe.sudoN) {
    if (!probe.sudo) {
      failures.push(
        `passwordless sudo is required when connecting as non-root user "${loginUser}", but sudo is not installed on ${host}. Install sudo or connect as root (--user root).`,
      );
    } else {
      failures.push(
        `passwordless sudo is required when connecting as non-root user "${loginUser}" on ${host}. Configure NOPASSWD for that user or connect as root (--user root).`,
      );
    }
  }
  if (!probe.dockerInstalled) {
    failures.push(
      `Docker Engine is not installed on ${host}. Install Docker Engine first (see https://docs.docker.com/engine/install/), then rerun deployer bootstrap; bootstrap does not install Docker automatically.`,
    );
  } else if (!probe.dockerDaemon) {
    failures.push(
      `the Docker daemon is not running or not accessible on ${host}. Start Docker (for example: systemctl start docker) and rerun deployer bootstrap.`,
    );
  }
  if (!probe.curl) {
    failures.push(`curl is not installed on ${host}. Install curl and rerun deployer bootstrap.`);
  }
  if (!probe.sudo) {
    failures.push(
      `sudo is not installed on ${host}. Install sudo and rerun deployer bootstrap (it is required for the restricted SSH forced command).`,
    );
  }
  if (!probe.visudo) {
    failures.push(
      `visudo is not installed on ${host}. Install sudo (which provides visudo) and rerun deployer bootstrap.`,
    );
  }
  return failures;
}

async function prepareLocalKeys(
  options: BootstrapOptions,
  home: string,
  dependencies: BootstrapDependencies & {
    writeFile: NonNullable<BootstrapDependencies["writeFile"]>;
    fileExists: NonNullable<BootstrapDependencies["fileExists"]>;
    mkdir: NonNullable<BootstrapDependencies["mkdir"]>;
    prompt: NonNullable<BootstrapDependencies["prompt"]>;
  },
): Promise<{ deploy: LocalKey; admin: LocalKey }> {
  const defaultDeploy = resolve(home, ".ssh", "deployer");
  const defaultAdmin = resolve(home, ".ssh", "deployer-admin");

  let deployPath =
    options.deployKey === undefined
      ? defaultDeploy
      : normalizeLocalPath(options.deployKey, home, "deploy");
  let adminPath =
    options.adminKey === undefined
      ? defaultAdmin
      : normalizeLocalPath(options.adminKey, home, "admin");

  if (dependencies.stdinIsTTY) {
    if (options.deployKey === undefined) {
      const answer = await dependencies.prompt("Deploy SSH key path", defaultDeploy);
      deployPath = normalizeLocalPath(
        answer.trim() === "" ? defaultDeploy : answer,
        home,
        "deploy",
      );
    }
    if (options.adminKey === undefined) {
      const answer = await dependencies.prompt("Admin SSH key path", defaultAdmin);
      adminPath = normalizeLocalPath(answer.trim() === "" ? defaultAdmin : answer, home, "admin");
    }
  }

  if (deployPath === adminPath) {
    throw new BootstrapError(
      "deploy and admin SSH keys must use different paths; use separate keys for deploy/redeploy and admin commands",
    );
  }

  const deploy = await ensureKey(deployPath, "deploy", "deployer-deploy", dependencies);
  const admin = await ensureKey(adminPath, "admin", "deployer-admin", dependencies);
  if (keyIdentity(deploy.publicKey) === keyIdentity(admin.publicKey)) {
    throw new BootstrapError(
      "deploy and admin SSH public keys must be different; use separate keys for deploy/redeploy and admin commands",
    );
  }

  return { deploy, admin };
}

function normalizeLocalPath(value: string, home: string, role: string): string {
  const trimmed = value.trim();
  if (trimmed === "") {
    throw new BootstrapError(`${role} SSH key path cannot be empty`);
  }
  if (trimmed.includes("\0") || /[\r\n]/.test(trimmed)) {
    throw new BootstrapError(`${role} SSH key path cannot contain newlines or NUL bytes`);
  }
  let expanded = trimmed;
  if (expanded === "~") expanded = home;
  else if (expanded.startsWith("~/")) expanded = join(home, expanded.slice(2));
  return resolve(expanded);
}

async function ensureKey(
  privatePath: string,
  role: "deploy" | "admin",
  comment: string,
  dependencies: BootstrapDependencies & {
    writeFile: NonNullable<BootstrapDependencies["writeFile"]>;
    fileExists: NonNullable<BootstrapDependencies["fileExists"]>;
    mkdir: NonNullable<BootstrapDependencies["mkdir"]>;
  },
): Promise<LocalKey> {
  const publicPath = `${privatePath}.pub`;
  const privateExists = await dependencies.fileExists(privatePath);

  if (!privateExists) {
    if (await dependencies.fileExists(publicPath)) {
      throw new BootstrapError(
        `${role} public key ${publicPath} exists but private key ${privatePath} is missing; refusing to overwrite existing key files`,
      );
    }
    await dependencies.mkdir(dirname(privatePath), { recursive: true, mode: 0o700 });
    dependencies.outLog(`Creating ${role} SSH key: ${privatePath}`);
    const created = await runProcess(
      dependencies.spawn,
      "ssh-keygen",
      ["-t", "ed25519", "-N", "", "-C", comment, "-f", privatePath],
      { stdio: ["ignore", "inherit", "inherit"] },
    );
    if (created.spawnError !== undefined) {
      throw new BootstrapError(`cannot run ssh-keygen: ${created.spawnError}`);
    }
    if (created.code !== 0) {
      throw new BootstrapError(
        `ssh-keygen failed to create ${role} key at ${privatePath} (exit code ${created.code})`,
      );
    }
    if (
      !(await dependencies.fileExists(privatePath)) ||
      !(await dependencies.fileExists(publicPath))
    ) {
      throw new BootstrapError(
        `ssh-keygen did not create both ${privatePath} and ${publicPath}; check your SSH key setup`,
      );
    }
    const publicKey = await readPublicKeyFile(publicPath, role, dependencies.readFile);
    dependencies.outLog(`Created ${role} SSH key: ${privatePath}`);
    return { privatePath, publicPath, publicKey };
  }

  if (!(await dependencies.fileExists(publicPath))) {
    dependencies.outLog(`Deriving missing public key for ${role} key: ${publicPath}`);
    const derived = await runProcess(dependencies.spawn, "ssh-keygen", ["-y", "-f", privatePath], {
      stdio: ["ignore", "pipe", "inherit"],
      captureStdout: true,
    });
    if (derived.spawnError !== undefined) {
      throw new BootstrapError(`cannot run ssh-keygen: ${derived.spawnError}`);
    }
    if (derived.code !== 0) {
      throw new BootstrapError(
        `cannot derive ${role} public key from ${privatePath}: ssh-keygen -y failed (exit code ${derived.code})`,
      );
    }
    const publicKey = normalizePublicKey(
      Buffer.from(derived.stdout).toString("utf8"),
      role,
      publicPath,
    );
    try {
      await dependencies.writeFile(publicPath, Buffer.from(`${publicKey}\n`), {
        mode: 0o644,
        flag: "wx",
      });
    } catch (error) {
      throw new BootstrapError(
        `cannot write ${publicPath}: ${errorMessage(error)} (existing files are never overwritten)`,
      );
    }
    dependencies.outLog(`Wrote ${publicPath}`);
    return { privatePath, publicPath, publicKey };
  }

  const publicKey = await readPublicKeyFile(publicPath, role, dependencies.readFile);
  dependencies.outLog(`Using existing ${role} SSH key: ${privatePath}`);
  return { privatePath, publicPath, publicKey };
}

async function readPublicKeyFile(
  publicPath: string,
  role: "deploy" | "admin",
  readFile: (path: string) => Promise<Uint8Array>,
): Promise<string> {
  let data: Uint8Array;
  try {
    data = await readFile(publicPath);
  } catch (error) {
    throw new BootstrapError(
      `cannot read ${role} public key ${publicPath}: ${errorMessage(error)}`,
    );
  }
  return normalizePublicKey(Buffer.from(data).toString("utf8"), role, publicPath);
}

function normalizePublicKey(raw: string, role: "deploy" | "admin", source: string): string {
  if (raw.includes("\0")) {
    throw new BootstrapError(`invalid ${role} SSH public key in ${source}: contains NUL`);
  }
  const lines = raw
    .replace(/\r/g, "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  if (lines.length === 0) {
    throw new BootstrapError(`invalid ${role} SSH public key in ${source}: file is empty`);
  }
  if (lines.length > 1) {
    throw new BootstrapError(
      `invalid ${role} SSH public key in ${source}: expected a single public key line`,
    );
  }
  const key = lines[0] ?? "";
  if (!PUBLIC_KEY_PATTERN.test(key)) {
    throw new BootstrapError(
      `invalid ${role} SSH public key in ${source}: expected a one-line OpenSSH public key`,
    );
  }
  return key;
}

function keyIdentity(publicKey: string): string {
  const [type = "", blob = ""] = publicKey.split(/[ \t]+/);
  return `${type} ${blob}`;
}

async function loadPayload(readFile: (path: string) => Promise<Uint8Array>): Promise<string> {
  const payloadPath = join(dirname(fileURLToPath(import.meta.url)), "bootstrap-server.sh");
  let data: Uint8Array;
  try {
    data = await readFile(payloadPath);
  } catch (error) {
    throw new BootstrapError(
      `cannot read bundled bootstrap payload at ${payloadPath}: ${errorMessage(error)}. Reinstall @dldc/deployer-cli.`,
    );
  }
  const text = Buffer.from(data).toString("utf8");
  if (text.trim() === "") {
    throw new BootstrapError(`bundled bootstrap payload at ${payloadPath} is empty`);
  }
  return text;
}

async function testConnection(
  connection: SshConnection,
  dependencies: BootstrapDependencies,
): Promise<number> {
  const args = sshRemoteArgs({ ...connection, remoteCommand: "true" });
  const result = await runProcess(dependencies.spawn, "ssh", args, {
    stdio: ["ignore", "inherit", "inherit"],
  });
  if (result.spawnError !== undefined) {
    dependencies.errorLog(`error: cannot run ssh: ${result.spawnError}`);
    return 1;
  }
  if (result.code !== 0) {
    if (result.code === 255) {
      dependencies.errorLog(
        `error: SSH connection failed for ${connection.user}@${connection.host} (host unreachable or key not accepted). Check --host, --port, --identity, or your SSH config.`,
      );
    } else {
      dependencies.errorLog(
        `error: SSH connection test failed for ${connection.user}@${connection.host} with exit code ${result.code}`,
      );
    }
    return result.code;
  }
  return 0;
}

async function probePrerequisites(
  connection: SshConnection,
  dependencies: BootstrapDependencies,
): Promise<RemoteProbe | number> {
  const args = sshRemoteArgs({ ...connection, remoteCommand: "sh -s" });
  const result = await runProcess(dependencies.spawn, "ssh", args, {
    stdio: ["pipe", "pipe", "inherit"],
    input: Buffer.from(PROBE_SCRIPT),
    captureStdout: true,
  });
  if (result.spawnError !== undefined) {
    dependencies.errorLog(`error: cannot run ssh: ${result.spawnError}`);
    return 1;
  }
  if (result.code !== 0) {
    if (result.code === 255) {
      dependencies.errorLog(
        `error: SSH connection failed for ${connection.user}@${connection.host} while checking prerequisites.`,
      );
    } else {
      dependencies.errorLog(
        `error: prerequisite check failed on ${connection.host} with exit code ${result.code}`,
      );
    }
    return result.code;
  }
  const values = parseProbeOutput(Buffer.from(result.stdout).toString("utf8"));
  if (values.size === 0) {
    dependencies.errorLog(
      `error: could not read prerequisite results from ${connection.host}; make sure sh is available over SSH.`,
    );
    return 1;
  }
  return {
    os: values.get("os") ?? "unknown",
    uid: values.get("uid") ?? "unknown",
    sudoN: values.get("sudo_n") === "1",
    sudo: values.get("sudo") === "1",
    visudo: values.get("visudo") === "1",
    dockerInstalled: values.get("docker_installed") === "1",
    dockerDaemon: values.get("docker_daemon") === "1",
    curl: values.get("curl") === "1",
  };
}

function parseProbeOutput(output: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const line of output.replace(/\r/g, "").split("\n")) {
    const match = /^DEPLOYER_PROBE ([a-z_]+)=(.*)$/.exec(line.trim());
    if (match !== null) {
      values.set(match[1] ?? "", match[2] ?? "");
    }
  }
  return values;
}

async function createRemoteTempDir(
  connection: SshConnection,
  dependencies: BootstrapDependencies,
): Promise<string> {
  const args = sshRemoteArgs({ ...connection, remoteCommand: CREATE_TEMP_COMMAND });
  const result = await runProcess(dependencies.spawn, "ssh", args, {
    stdio: ["ignore", "pipe", "inherit"],
    captureStdout: true,
  });
  if (result.spawnError !== undefined) {
    throw new BootstrapError(`cannot run ssh: ${result.spawnError}`);
  }
  if (result.code !== 0) {
    throw new BootstrapError(
      `could not create remote temporary directory on ${connection.host} (ssh exit code ${result.code})`,
    );
  }
  const output = Buffer.from(result.stdout).toString("utf8");
  const tempDir = output
    .replace(/\r/g, "")
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line !== "");
  if (
    tempDir === undefined ||
    !tempDir.startsWith("/") ||
    tempDir.includes("\0") ||
    /[\r\n]/.test(tempDir)
  ) {
    throw new BootstrapError("server returned an invalid temporary directory path");
  }
  return tempDir;
}

async function copyPublicKeys(
  connection: SshConnection,
  tempDir: string,
  keys: { deploy: LocalKey; admin: LocalKey },
  dependencies: BootstrapDependencies,
): Promise<number> {
  const files: [string, LocalKey][] = [
    ["deploy.pub", keys.deploy],
    ["admin.pub", keys.admin],
  ];
  for (const [name, key] of files) {
    const remotePath = `${tempDir}/${name}`;
    const remoteCommand = `sh -c 'umask 077; cat > "$1" && chmod 600 "$1"' sh ${shellQuote(remotePath)}`;
    const args = sshRemoteArgs({ ...connection, remoteCommand });
    const result = await runProcess(dependencies.spawn, "ssh", args, {
      stdio: ["pipe", "inherit", "inherit"],
      input: Buffer.from(`${key.publicKey}\n`),
    });
    if (result.spawnError !== undefined) {
      dependencies.errorLog(`error: cannot run ssh: ${result.spawnError}`);
      return 1;
    }
    if (result.code !== 0) {
      dependencies.errorLog(
        `error: failed to copy ${name} to ${connection.host} (exit code ${result.code})`,
      );
      return result.code;
    }
  }
  return 0;
}

async function streamPayload(
  connection: SshConnection,
  useSudo: boolean,
  tempDir: string,
  options: BootstrapOptions,
  payload: string,
  env: NodeJS.ProcessEnv,
  dependencies: BootstrapDependencies,
): Promise<number> {
  const payloadArgs = buildPayloadArgs(tempDir, options);
  const remoteCommand = `${useSudo ? "sudo -n " : ""}bash -s -- ${payloadArgs
    .map((arg) => shellQuote(arg))
    .join(" ")}`;
  const script = injectToken(payload, env.DEPLOYER_TOKEN);
  const args = sshRemoteArgs({ ...connection, remoteCommand });
  const result = await runProcess(dependencies.spawn, "ssh", args, {
    stdio: ["pipe", "inherit", "inherit"],
    input: Buffer.from(script),
  });
  if (result.spawnError !== undefined) {
    dependencies.errorLog(`error: cannot run ssh: ${result.spawnError}`);
    return 1;
  }
  if (result.code !== 0) {
    dependencies.errorLog(
      `error: remote bootstrap failed on ${connection.host} with exit code ${result.code}`,
    );
    return result.code;
  }
  return 0;
}

function buildPayloadArgs(tempDir: string, options: BootstrapOptions): string[] {
  const args = [
    "--ssh-key-file",
    `${tempDir}/deploy.pub`,
    "--admin-ssh-key-file",
    `${tempDir}/admin.pub`,
    "--controller-image",
    options.controllerImage,
    "--runner-image",
    options.runnerImage,
    "--user",
    options.deployUser,
  ];
  if (options.dataDir !== undefined) args.push("--data-dir", options.dataDir);
  if (options.envName !== undefined) args.push("--env-name", options.envName);
  if (options.envKind !== undefined) args.push("--env-kind", options.envKind);
  if (options.envColor !== undefined) args.push("--env-color", options.envColor);
  if (options.logMaxSize !== undefined) args.push("--log-max-size", options.logMaxSize);
  if (options.logMaxFiles !== undefined) args.push("--log-max-files", options.logMaxFiles);
  if (options.storageRoots !== undefined) args.push("--storage-roots", options.storageRoots);
  if (options.swarmAdvertiseAddr !== undefined) {
    args.push("--swarm-advertise-addr", options.swarmAdvertiseAddr);
  }
  if (options.skipPull) args.push("--skip-pull");
  return args;
}

function injectToken(payload: string, token: string | undefined): string {
  if (token === undefined || token === "") return payload;
  if (token.includes("\n") || token.includes("\r") || token.includes("\0")) {
    throw new BootstrapError("DEPLOYER_TOKEN must be a single line");
  }
  const assignment = `DEPLOYER_TOKEN=${shellQuote(token)}\n`;
  if (payload.startsWith("#!")) {
    const newline = payload.indexOf("\n");
    if (newline !== -1) {
      return payload.slice(0, newline + 1) + assignment + payload.slice(newline + 1);
    }
  }
  return assignment + payload;
}

async function cleanupRemoteTempDir(
  connection: SshConnection,
  tempDir: string,
  dependencies: BootstrapDependencies,
): Promise<void> {
  const args = sshRemoteArgs({
    ...connection,
    remoteCommand: `rm -rf -- ${shellQuote(tempDir)}`,
  });
  const result = await runProcess(dependencies.spawn, "ssh", args, {
    stdio: ["ignore", "inherit", "inherit"],
  });
  if (result.spawnError !== undefined) {
    dependencies.errorLog(
      `warning: cannot remove remote temporary directory ${tempDir}: ${result.spawnError}`,
    );
  } else if (result.code !== 0) {
    dependencies.errorLog(
      `warning: could not remove remote temporary directory ${tempDir} (ssh exit code ${result.code})`,
    );
  }
}

function printNextSteps(
  options: BootstrapOptions,
  keys: { deploy: LocalKey; admin: LocalKey },
  dependencies: BootstrapDependencies,
): void {
  const host = shellDisplay(options.host);
  const deployUserEnv =
    options.deployUser === "deployer" ? "" : ` DEPLOY_USER=${shellDisplay(options.deployUser)}`;
  const deployPath = shellDisplay(keys.deploy.privatePath);
  const adminPath = shellDisplay(keys.admin.privatePath);

  dependencies.outLog("");
  dependencies.outLog("Bootstrap complete. Next steps:");
  dependencies.outLog("");
  dependencies.outLog(
    "CI should receive only DEPLOY_HOST and the private deploy key contents as a secret (for example a GitHub Actions secret such as DEPLOYER_SSH_KEY, or workflow-specific names); write it to a file on the runner and pass --identity <file> (or set DEPLOY_KEY to that file path). Never put the admin key in CI:",
  );
  dependencies.outLog(`  DEPLOY_HOST=${host}${deployUserEnv}`);
  dependencies.outLog(
    `  CI secret: contents of ${keys.deploy.privatePath} (for example DEPLOYER_SSH_KEY), written to a file on the runner`,
  );
  dependencies.outLog(
    `  DEPLOY_HOST=${host}${deployUserEnv} npx @dldc/deployer-cli deploy artifacts/*.tgz --identity <deploy-key-file>`,
  );
  dependencies.outLog("");
  dependencies.outLog(
    "Local deploy/redeploy examples (DEPLOY_KEY is a path to the deploy key file):",
  );
  dependencies.outLog(
    `  DEPLOY_HOST=${host}${deployUserEnv} DEPLOY_KEY=${deployPath} npx @dldc/deployer-cli deploy artifacts/*.tgz`,
  );
  dependencies.outLog(
    `  DEPLOY_HOST=${host}${deployUserEnv} DEPLOY_KEY=${deployPath} npx @dldc/deployer-cli redeploy --message "manual redeploy"`,
  );
  dependencies.outLog("");
  dependencies.outLog(
    "Admin/secrets and state access from this machine (admin key stays local, never in CI):",
  );
  dependencies.outLog(
    `  DEPLOY_HOST=${host}${deployUserEnv} DEPLOY_ADMIN_KEY=${adminPath} npx @dldc/deployer-cli secrets list`,
  );
  dependencies.outLog(
    `  printf '%s\\n' "$VALUE" | DEPLOY_HOST=${host}${deployUserEnv} DEPLOY_ADMIN_KEY=${adminPath} npx @dldc/deployer-cli secrets set app NAME`,
  );
  dependencies.outLog(
    `  DEPLOY_HOST=${host}${deployUserEnv} DEPLOY_ADMIN_KEY=${adminPath} npx @dldc/deployer-cli state backups list`,
  );
  dependencies.outLog(
    `  DEPLOY_HOST=${host}${deployUserEnv} DEPLOY_ADMIN_KEY=${adminPath} npx @dldc/deployer-cli state schedule show`,
  );
  dependencies.outLog("");
  dependencies.outLog(
    "Then point DNS at the host, open SSH and HTTP/HTTPS for your reverse proxy, run docker login on the host for private registries, and push the deploy repository to trigger the first deploy.",
  );
}

function shellDisplay(value: string): string {
  return /^[A-Za-z0-9_./:@%+,-]+$/.test(value) ? value : shellQuote(value);
}

function runProcess(
  spawn: SpawnSsh,
  command: string,
  args: string[],
  options: {
    stdio: ("pipe" | "ignore" | "inherit")[];
    input?: Uint8Array;
    captureStdout?: boolean;
  },
): Promise<ProcessResult> {
  return new Promise((resolvePromise) => {
    let child: SshChild;
    try {
      child = spawn(command, args, { stdio: options.stdio });
    } catch (error) {
      resolvePromise({
        code: 1,
        stdout: new Uint8Array(),
        spawnError: errorMessage(error),
      });
      return;
    }

    const chunks: Uint8Array[] = [];
    let spawnError: string | undefined;
    let settled = false;
    const finish = (code: number): void => {
      if (settled) return;
      settled = true;
      resolvePromise({
        code,
        stdout: chunks.length === 0 ? new Uint8Array() : Buffer.concat(chunks),
        ...(spawnError === undefined ? {} : { spawnError }),
      });
    };

    child.on("error", (error) => {
      spawnError = error.message;
      finish(1);
    });
    child.on("close", (code) => {
      finish(code ?? 1);
    });

    if (options.captureStdout && child.stdout !== null && child.stdout !== undefined) {
      child.stdout.on("data", (chunk) => {
        chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk));
      });
    }

    if (options.input !== undefined && child.stdin !== null && child.stdin !== undefined) {
      child.stdin.on("error", () => {
        // ssh exiting early is reported by the close handler.
      });
      try {
        child.stdin.end(options.input);
      } catch (error) {
        spawnError = errorMessage(error);
        finish(1);
      }
    }
  });
}

async function defaultFileExists(path: string): Promise<boolean> {
  try {
    await fsStat(path);
    return true;
  } catch {
    return false;
  }
}

async function defaultPrompt(question: string, defaultValue: string): Promise<string> {
  const readline = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await readline.question(`${question} [${defaultValue}]: `);
    return answer.trim() === "" ? defaultValue : answer;
  } finally {
    readline.close();
  }
}

function envNonEmpty(value: string | undefined): string | undefined {
  return value === undefined || value === "" ? undefined : value;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
