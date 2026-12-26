import { readFile as fsReadFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { HelpRequested, UsageError, parseArgs } from "./args.ts";
import { evaluatePrerequisites, shellQuote, type RemoteProbe } from "./bootstrap.ts";
import { main, type SshChild, type SpawnSsh } from "./main.ts";

const HOME = "/home/tester";
const DEPLOY_PATH = `${HOME}/.ssh/deployer`;
const ADMIN_PATH = `${HOME}/.ssh/deployer-admin`;
const REMOTE_TMP = "/tmp/deployer-bootstrap.AbC123";
const DEPLOY_PUB = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDeployKeyMaterialHere deployer-deploy";
const ADMIN_PUB = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAdminKeyMaterialHere deployer-admin";

interface FakeChild {
  child: SshChild;
  emit(event: "error" | "close", value: Error | number | null): void;
  emitStdout(chunk: Uint8Array | string): void;
  stdinEndCalls: Uint8Array[][];
}

function fakeChild(): FakeChild {
  const listeners = new Map<string, ((value: unknown) => void)[]>();
  const stdoutListeners: ((chunk: Uint8Array | string) => void)[] = [];
  const stdinEndCalls: Uint8Array[][] = [];
  const stdout = {
    on(event: string, listener: (chunk: Uint8Array | string) => void) {
      if (event === "data") stdoutListeners.push(listener);
      return stdout;
    },
  };
  const child = {
    on(event: string, listener: (value: unknown) => void) {
      const existing = listeners.get(event) ?? [];
      existing.push(listener);
      listeners.set(event, existing);
      return child;
    },
    stdin: {
      on() {
        // no-op
      },
      end(...args: unknown[]) {
        if (args.length > 0 && args[0] !== undefined) {
          stdinEndCalls.push([Buffer.from(args[0] as Uint8Array)]);
        } else {
          stdinEndCalls.push([]);
        }
      },
    },
    stdout,
  } as unknown as SshChild;

  return {
    child,
    emit(event, value) {
      for (const listener of listeners.get(event) ?? []) listener(value);
    },
    emitStdout(chunk) {
      for (const listener of stdoutListeners) listener(chunk);
    },
    stdinEndCalls,
  };
}

interface SpawnCall {
  command: string;
  args: string[];
  stdio: string[];
  fake: FakeChild;
}

type ProbeValues = Record<
  "os" | "uid" | "sudo_n" | "sudo" | "visudo" | "docker_installed" | "docker_daemon" | "curl",
  string
>;

const DEFAULT_PROBE: ProbeValues = {
  os: "Linux",
  uid: "0",
  sudo_n: "1",
  sudo: "1",
  visudo: "1",
  docker_installed: "1",
  docker_daemon: "1",
  curl: "1",
};

interface HarnessOptions {
  files?: Record<string, string>;
  tty?: boolean;
  promptAnswers?: string[];
  connectionCode?: number;
  probe?: Partial<ProbeValues>;
  probeOutput?: string;
  probeCode?: number;
  tempDir?: string;
  tempDirCode?: number;
  copyFail?: "deploy" | "admin";
  copyFailCode?: number;
  streamCode?: number;
  cleanupCode?: number;
  keygenFail?: boolean;
  deriveFail?: boolean;
  derivedKeys?: Record<string, string>;
  spawnErrorFor?: (command: string, args: string[]) => string | undefined;
}

class Harness {
  readonly files = new Map<string, string>();
  readonly calls: SpawnCall[] = [];
  readonly prompts: { question: string; defaultValue: string }[] = [];
  readonly mkdirCalls: { path: string; options?: { recursive?: boolean; mode?: number } }[] = [];
  readonly writeCalls: { path: string; mode?: number; flag?: string }[] = [];
  readonly out: string[] = [];
  readonly err: string[] = [];
  readonly options: HarnessOptions;
  readonly promptAnswers: string[];

  constructor(options: HarnessOptions = {}) {
    this.options = options;
    this.promptAnswers = [...(options.promptAnswers ?? [])];
    const initial = options.files ?? {
      [DEPLOY_PATH]: "PRIVATE-DEPLOY\n",
      [`${DEPLOY_PATH}.pub`]: `${DEPLOY_PUB}\n`,
      [ADMIN_PATH]: "PRIVATE-ADMIN\n",
      [`${ADMIN_PATH}.pub`]: `${ADMIN_PUB}\n`,
    };
    for (const [path, content] of Object.entries(initial)) this.files.set(path, content);
  }

  readonly spawn: SpawnSsh = (command, args, spawnOptions) => {
    const fake = fakeChild();
    const call: SpawnCall = { command, args, stdio: spawnOptions.stdio, fake };
    this.calls.push(call);
    queueMicrotask(() => this.handle(call));
    return fake.child;
  };

  readonly readFile = async (path: string): Promise<Uint8Array> => {
    if (this.files.has(path)) return Buffer.from(this.files.get(path) ?? "");
    return await fsReadFile(path);
  };

  readonly writeFile = async (
    path: string,
    data: Uint8Array,
    options?: { mode?: number; flag?: string },
  ): Promise<void> => {
    if (options?.flag === "wx" && this.files.has(path)) {
      throw Object.assign(new Error("EEXIST: file already exists"), { code: "EEXIST" });
    }
    this.writeCalls.push({ path, mode: options?.mode, flag: options?.flag });
    this.files.set(path, Buffer.from(data).toString("utf8"));
  };

  readonly fileExists = async (path: string): Promise<boolean> => this.files.has(path);

  readonly mkdir = async (
    path: string,
    options?: { recursive?: boolean; mode?: number },
  ): Promise<void> => {
    this.mkdirCalls.push({ path, options });
  };

  readonly prompt = async (question: string, defaultValue: string): Promise<string> => {
    this.prompts.push({ question, defaultValue });
    return this.promptAnswers.length > 0 ? (this.promptAnswers.shift() ?? "") : defaultValue;
  };

  async run(argv: string[], env: NodeJS.ProcessEnv = {}): Promise<number> {
    return await main(argv, env, {
      stdinIsTTY: this.options.tty ?? false,
      spawn: this.spawn,
      readFile: this.readFile,
      writeFile: this.writeFile,
      fileExists: this.fileExists,
      mkdir: this.mkdir,
      prompt: this.prompt,
      homeDir: HOME,
      outLog: (message) => this.out.push(message),
      errorLog: (message) => this.err.push(message),
    });
  }

  sshCalls(): SpawnCall[] {
    return this.calls.filter((call) => call.command === "ssh");
  }

  remoteCommands(): string[] {
    return this.sshCalls().map((call) => call.args.at(-1) ?? "");
  }

  findSshCall(fragment: string): SpawnCall | undefined {
    return this.sshCalls().find((call) => (call.args.at(-1) ?? "").includes(fragment));
  }

  stdinText(call: SpawnCall): string {
    return call.fake.stdinEndCalls
      .map((parts) => parts.map((part) => Buffer.from(part).toString("utf8")).join(""))
      .join("");
  }

  private handle(call: SpawnCall): void {
    const spawnError = this.options.spawnErrorFor?.(call.command, call.args);
    if (spawnError !== undefined) {
      call.fake.emit("error", new Error(spawnError));
      return;
    }

    if (call.command === "ssh-keygen") {
      const fail = call.args.includes("-y") ? this.options.deriveFail : this.options.keygenFail;
      if (fail) {
        call.fake.emit("close", 1);
        return;
      }
      const fIndex = call.args.indexOf("-f");
      const keyPath = fIndex === -1 ? undefined : call.args[fIndex + 1];
      if (call.args.includes("-y")) {
        const derived =
          (keyPath === undefined ? undefined : this.options.derivedKeys?.[keyPath]) ?? DEPLOY_PUB;
        call.fake.emitStdout(`${derived}\n`);
        call.fake.emit("close", 0);
        return;
      }
      const commentIndex = call.args.indexOf("-C");
      const comment = commentIndex === -1 ? "" : (call.args[commentIndex + 1] ?? "");
      const publicKey = comment === "deployer-admin" ? ADMIN_PUB : DEPLOY_PUB;
      if (keyPath !== undefined) {
        this.files.set(keyPath, `PRIVATE-${comment}\n`);
        this.files.set(`${keyPath}.pub`, `${publicKey}\n`);
      }
      call.fake.emit("close", 0);
      return;
    }

    if (call.command !== "ssh") {
      call.fake.emit("close", 1);
      return;
    }

    const remote = call.args.at(-1) ?? "";
    if (remote === "true") {
      call.fake.emit("close", this.options.connectionCode ?? 0);
      return;
    }
    if (remote === "sh -s") {
      const values = { ...DEFAULT_PROBE, ...this.options.probe };
      const output =
        this.options.probeOutput ??
        Object.entries(values)
          .map(([key, value]) => `DEPLOYER_PROBE ${key}=${value}\n`)
          .join("");
      if (output !== "") call.fake.emitStdout(output);
      call.fake.emit("close", this.options.probeCode ?? 0);
      return;
    }
    if (remote.includes("mktemp -d")) {
      if ((this.options.tempDirCode ?? 0) !== 0) {
        call.fake.emit("close", this.options.tempDirCode ?? 1);
        return;
      }
      call.fake.emitStdout(`${this.options.tempDir ?? REMOTE_TMP}\n`);
      call.fake.emit("close", 0);
      return;
    }
    if (remote.includes('cat > "$1"')) {
      const failingFile = this.options.copyFail;
      if (
        (failingFile === "deploy" && remote.includes("deploy.pub")) ||
        (failingFile === "admin" && remote.includes("admin.pub"))
      ) {
        call.fake.emit("close", this.options.copyFailCode ?? 1);
        return;
      }
      call.fake.emit("close", 0);
      return;
    }
    if (remote.includes("bash -s -- ")) {
      call.fake.emit("close", this.options.streamCode ?? 0);
      return;
    }
    if (remote.startsWith("rm -rf -- ")) {
      call.fake.emit("close", this.options.cleanupCode ?? 0);
      return;
    }
    call.fake.emit("close", 1);
  }
}

const bootstrapHost = ["bootstrap", "--host", "server.test"];

function parseBootstrap(
  argv: string[],
  env: NodeJS.ProcessEnv = {},
): import("./args.ts").BootstrapOptions {
  const options = parseArgs(argv, env);
  if (!("bootstrap" in options)) throw new Error("expected bootstrap options");
  return options.bootstrap;
}

describe("CLI bootstrap argument parsing and help", () => {
  it("parses defaults, flags, user@host and environment values", () => {
    expect(parseArgs(["bootstrap", "--host", "root@server.test"], {})).toEqual({
      bootstrap: {
        host: "server.test",
        user: "root",
        controllerImage: "ghcr.io/etienne-dldc/deployer:latest",
        runnerImage: "ghcr.io/etienne-dldc/deployer-runner-base:latest",
        deployUser: "deployer",
        skipPull: false,
      },
    });

    expect(
      parseArgs(
        [
          "bootstrap",
          "--host",
          "admin@server.test",
          "--port",
          "2222",
          "--identity",
          "/root/.ssh/id_ed25519",
          "--deploy-key",
          "/keys/deploy",
          "--admin-key",
          "/keys/admin",
          "--controller-image",
          "registry/controller:1.2.3",
          "--runner-image",
          "registry/runner:1.2.3",
          "--deploy-user",
          "deploy",
          "--data-dir",
          "/srv/deployer",
          "--env-name",
          "  Prod EU  ",
          "--env-kind",
          "Production",
          "--env-color",
          "#A1B2C3",
          "--log-max-size",
          "20m",
          "--log-max-files",
          "5",
          "--storage-roots",
          "/src/data,/srv/data",
          "--swarm-advertise-addr",
          "10.0.0.5",
          "--skip-pull",
        ],
        { DEPLOY_USER: "env-user" },
      ),
    ).toEqual({
      bootstrap: {
        host: "server.test",
        user: "admin",
        port: 2222,
        identity: "/root/.ssh/id_ed25519",
        deployKey: "/keys/deploy",
        adminKey: "/keys/admin",
        controllerImage: "registry/controller:1.2.3",
        runnerImage: "registry/runner:1.2.3",
        deployUser: "deploy",
        dataDir: "/srv/deployer",
        envName: "Prod EU",
        envKind: "production",
        envColor: "#a1b2c3",
        logMaxSize: "20m",
        logMaxFiles: "5",
        storageRoots: "/src/data,/srv/data",
        swarmAdvertiseAddr: "10.0.0.5",
        skipPull: true,
      },
    });

    expect(
      parseArgs(["bootstrap"], {
        DEPLOY_HOST: "deployer@env-host.test",
        DEPLOY_PORT: "2200",
        DEPLOY_KEY: "/env/deploy",
        DEPLOY_ADMIN_KEY: "/env/admin",
        DEPLOYER_CONTROLLER_IMAGE: "env/controller:1",
        DEPLOYER_RUNNER_IMAGE: "env/runner:1",
        DEPLOYER_USER: "env-deploy-user",
        DEPLOYER_DATA_DIR: "/env/data",
        DEPLOYER_ENV_NAME: "Staging",
        DEPLOYER_ENV_KIND: "staging",
        DEPLOYER_ENV_COLOR: "amber",
        DEPLOYER_LOG_MAX_SIZE: "5m",
        DEPLOYER_LOG_MAX_FILES: "2",
        DEPLOYER_STORAGE_ROOTS: "/env/root",
        DEPLOYER_SWARM_ADVERTISE_ADDR: "192.0.2.1",
        DEPLOYER_SKIP_PULL: "1",
      }),
    ).toEqual({
      bootstrap: {
        host: "env-host.test",
        user: "deployer",
        port: 2200,
        deployKey: "/env/deploy",
        adminKey: "/env/admin",
        controllerImage: "env/controller:1",
        runnerImage: "env/runner:1",
        deployUser: "env-deploy-user",
        dataDir: "/env/data",
        envName: "Staging",
        envKind: "staging",
        envColor: "amber",
        logMaxSize: "5m",
        logMaxFiles: "2",
        storageRoots: "/env/root",
        swarmAdvertiseAddr: "192.0.2.1",
        skipPull: true,
      },
    });
  });

  it("defaults bootstrap login to root, ignores DEPLOY_USER, and prefers --user over user@host", () => {
    expect(parseBootstrap(["bootstrap", "--host", "host.test"]).user).toBe("root");
    expect(
      parseBootstrap(["bootstrap", "--host", "host.test"], { DEPLOY_USER: "deployer" }).user,
    ).toBe("root");
    expect(
      parseBootstrap(["bootstrap", "--host", "hostuser@host.test"], { DEPLOY_USER: "deployer" })
        .user,
    ).toBe("hostuser");
    expect(
      parseBootstrap(["bootstrap", "--host", "hostuser@host.test", "--user", "flaguser"], {
        DEPLOY_USER: "deployer",
      }).user,
    ).toBe("flaguser");
  });

  it("rejects bootstrap usage mistakes and treats help as a request", () => {
    expect(() => parseArgs(["bootstrap"], {})).toThrow(/missing host/);
    expect(() => parseArgs(["bootstrap", "--host", "h", "--nope"], {})).toThrow(UsageError);
    expect(() => parseArgs(["bootstrap", "--host"], {})).toThrow(/needs a value/);
    expect(() => parseArgs(["bootstrap", "--host", "h", "--port", "0"], {})).toThrow(
      /invalid ssh port/,
    );
    expect(() => parseArgs(["bootstrap", "--host", "h", "extra"], {})).toThrow(
      /unexpected argument/,
    );
    expect(() => parseArgs(["bootstrap", "--host", "h", "--controller-image", ""], {})).toThrow(
      /needs a value/,
    );
    expect(() => parseArgs(["bootstrap", "--host", "h", "--env-name", "x".repeat(33)], {})).toThrow(
      /DEPLOYER_ENV_NAME/,
    );
    expect(() => parseArgs(["bootstrap", "--host", "h", "--env-name", "line\nbreak"], {})).toThrow(
      /DEPLOYER_ENV_NAME/,
    );
    expect(() => parseArgs(["bootstrap", "--host", "h", "--env-kind", "qa"], {})).toThrow(
      /DEPLOYER_ENV_KIND/,
    );
    for (const color of ["pink", "#abc", "#12345g", "rgb(0,0,0)"]) {
      expect(() => parseArgs(["bootstrap", "--host", "h", "--env-color", color], {})).toThrow(
        /DEPLOYER_ENV_COLOR/,
      );
    }
    expect(() => parseArgs(["bootstrap", "--help"], {})).toThrow(HelpRequested);
    expect(() => parseArgs(["bootstrap", "-h"], {})).toThrow(HelpRequested);
  });

  it("includes bootstrap usage and options in CLI help", async () => {
    const lines: string[] = [];
    const code = await main(["--help"], {}, { outLog: (line) => lines.push(line) });
    expect(code).toBe(0);
    const help = lines.join("\n");
    expect(help).toContain("deployer bootstrap --host <host>");
    expect(help).toContain("--deploy-key");
    expect(help).toContain("--admin-key");
    expect(help).toContain("--controller-image");
    expect(help).toContain("DEPLOYER_CONTROLLER_IMAGE");
    expect(help).toContain("DEPLOY_ADMIN_KEY");
    expect(help).toContain("--env-name");
    expect(help).toContain("--env-kind");
    expect(help).toContain("--env-color");
    expect(help).toContain("DEPLOYER_ENV_NAME");
    expect(help).toContain("DEPLOYER_ENV_KIND");
    expect(help).toContain("DEPLOYER_ENV_COLOR");
  });
});

describe("CLI bootstrap local key handling", () => {
  it("prompts for deploy and admin key paths with defaults when interactive", async () => {
    const harness = new Harness({
      files: {},
      tty: true,
      promptAnswers: [`${HOME}/.ssh/custom-deploy`, `${HOME}/.ssh/custom-admin`],
    });
    const code = await harness.run(bootstrapHost);

    expect(code).toBe(0);
    expect(harness.prompts).toEqual([
      { question: "Deploy SSH key path", defaultValue: DEPLOY_PATH },
      { question: "Admin SSH key path", defaultValue: ADMIN_PATH },
    ]);
    expect(harness.mkdirCalls).toEqual(
      expect.arrayContaining([{ path: `${HOME}/.ssh`, options: { recursive: true, mode: 0o700 } }]),
    );
    const keygens = harness.calls.filter((call) => call.command === "ssh-keygen");
    expect(keygens).toHaveLength(2);
    expect(keygens[0]?.args).toEqual([
      "-t",
      "ed25519",
      "-N",
      "",
      "-C",
      "deployer-deploy",
      "-f",
      `${HOME}/.ssh/custom-deploy`,
    ]);
    expect(keygens[1]?.args).toEqual([
      "-t",
      "ed25519",
      "-N",
      "",
      "-C",
      "deployer-admin",
      "-f",
      `${HOME}/.ssh/custom-admin`,
    ]);
    expect(harness.files.has(`${HOME}/.ssh/custom-deploy`)).toBe(true);
    expect(harness.files.has(`${HOME}/.ssh/custom-deploy.pub`)).toBe(true);
  });

  it("does not prompt when non-interactive and uses default paths", async () => {
    const harness = new Harness({ files: {}, tty: false });
    const code = await harness.run(bootstrapHost);
    expect(code).toBe(0);
    expect(harness.prompts).toEqual([]);
    const keygens = harness.calls.filter((call) => call.command === "ssh-keygen");
    expect(keygens.map((call) => call.args.at(-1))).toEqual([DEPLOY_PATH, ADMIN_PATH]);
  });

  it("creates missing keys signed with the expected comments and derived public key", async () => {
    const harness = new Harness({ files: {} });
    const code = await harness.run(bootstrapHost);
    expect(code).toBe(0);
    const keygens = harness.calls.filter((call) => call.command === "ssh-keygen");
    expect(keygens).toHaveLength(2);
    expect(keygens[0]?.args).toEqual([
      "-t",
      "ed25519",
      "-N",
      "",
      "-C",
      "deployer-deploy",
      "-f",
      DEPLOY_PATH,
    ]);
    expect(keygens[1]?.args).toEqual([
      "-t",
      "ed25519",
      "-N",
      "",
      "-C",
      "deployer-admin",
      "-f",
      ADMIN_PATH,
    ]);
  });

  it("derives a missing .pub from an existing private key without overwriting keys", async () => {
    const harness = new Harness({
      files: {
        [DEPLOY_PATH]: "PRIVATE-DEPLOY\n",
        [ADMIN_PATH]: "PRIVATE-ADMIN\n",
        [`${ADMIN_PATH}.pub`]: `${ADMIN_PUB}\n`,
      },
    });
    const code = await harness.run(bootstrapHost);
    expect(code).toBe(0);
    const keygens = harness.calls.filter((call) => call.command === "ssh-keygen");
    expect(keygens).toHaveLength(1);
    expect(keygens[0]?.args).toEqual(["-y", "-f", DEPLOY_PATH]);
    expect(harness.files.get(`${DEPLOY_PATH}.pub`)).toBe(`${DEPLOY_PUB}\n`);
    expect(harness.writeCalls).toEqual([{ path: `${DEPLOY_PATH}.pub`, mode: 0o644, flag: "wx" }]);
    // Existing public/admin key is preserved untouched.
    expect(harness.files.get(`${ADMIN_PATH}.pub`)).toBe(`${ADMIN_PUB}\n`);
  });

  it("never overwrites an existing .pub when the private key is missing", async () => {
    const harness = new Harness({
      files: { [`${DEPLOY_PATH}.pub`]: `${DEPLOY_PUB}\n` },
    });
    const code = await harness.run(bootstrapHost);
    expect(code).toBe(1);
    expect(harness.err.join("\n")).toContain("refusing to overwrite existing key files");
    expect(harness.calls.filter((call) => call.command === "ssh-keygen")).toEqual([]);
  });

  it("rejects the same path or the same public key for deploy and admin", async () => {
    const samePath = new Harness({});
    const samePathCode = await samePath.run([
      "bootstrap",
      "--host",
      "server.test",
      "--deploy-key",
      "/keys/shared",
      "--admin-key",
      "/keys/shared",
    ]);
    expect(samePathCode).toBe(1);
    expect(samePath.err.join("\n")).toContain("must use different paths");
    expect(samePath.calls).toEqual([]);

    const sameKey = new Harness({
      files: {
        [DEPLOY_PATH]: "PRIVATE-DEPLOY\n",
        [`${DEPLOY_PATH}.pub`]: `${DEPLOY_PUB}\n`,
        [ADMIN_PATH]: "PRIVATE-ADMIN\n",
        [`${ADMIN_PATH}.pub`]: `${DEPLOY_PUB}\n`,
      },
    });
    const sameKeyCode = await sameKey.run(bootstrapHost);
    expect(sameKeyCode).toBe(1);
    expect(sameKey.err.join("\n")).toContain("public keys must be different");
    expect(sameKey.sshCalls()).toEqual([]);
  });

  it("validates public key shape and ssh-keygen failures", async () => {
    const invalid = new Harness({
      files: {
        [DEPLOY_PATH]: "PRIVATE-DEPLOY\n",
        [`${DEPLOY_PATH}.pub`]: "not-a-key\n",
        [ADMIN_PATH]: "PRIVATE-ADMIN\n",
        [`${ADMIN_PATH}.pub`]: `${ADMIN_PUB}\n`,
      },
    });
    expect(await invalid.run(bootstrapHost)).toBe(1);
    expect(invalid.err.join("\n")).toContain("invalid deploy SSH public key");

    const multiline = new Harness({
      files: {
        [DEPLOY_PATH]: "PRIVATE-DEPLOY\n",
        [`${DEPLOY_PATH}.pub`]: `${DEPLOY_PUB}\n${ADMIN_PUB}\n`,
        [ADMIN_PATH]: "PRIVATE-ADMIN\n",
        [`${ADMIN_PATH}.pub`]: `${ADMIN_PUB}\n`,
      },
    });
    expect(await multiline.run(bootstrapHost)).toBe(1);
    expect(multiline.err.join("\n")).toContain("expected a single public key line");

    const failedKeygen = new Harness({ files: {}, keygenFail: true });
    expect(await failedKeygen.run(bootstrapHost)).toBe(1);
    expect(failedKeygen.err.join("\n")).toContain("ssh-keygen failed to create deploy key");
  });

  it("expands ~ and relative key paths and rejects duplicate normalized paths", async () => {
    const harness = new Harness({
      files: {},
      tty: false,
    });
    const code = await harness.run([
      "bootstrap",
      "--host",
      "server.test",
      "--deploy-key",
      "~/.ssh/deployer",
      "--admin-key",
      `${HOME}/.ssh/../.ssh/deployer-admin`,
    ]);
    expect(code).toBe(0);
    const keygens = harness.calls.filter((call) => call.command === "ssh-keygen");
    expect(keygens.map((call) => call.args.at(-1))).toEqual([DEPLOY_PATH, ADMIN_PATH]);
  });
});

describe("CLI bootstrap SSH checks and prerequisites", () => {
  it("checks the SSH connection first with BatchMode when non-interactive", async () => {
    const harness = new Harness({ tty: false });
    const code = await harness.run(
      ["bootstrap", "--host", "root@server.test", "--identity", "/root/key", "--port", "2222"],
      {},
    );
    expect(code).toBe(0);
    const first = harness.calls[0];
    expect(first?.command).toBe("ssh");
    expect(first?.args).toEqual([
      "-T",
      "-o",
      "StrictHostKeyChecking=accept-new",
      "-o",
      "BatchMode=yes",
      "-p",
      "2222",
      "-i",
      "/root/key",
      "-o",
      "IdentitiesOnly=yes",
      "root@server.test",
      "true",
    ]);
    expect(first?.stdio).toEqual(["ignore", "inherit", "inherit"]);
  });

  it("omits BatchMode when interactive and reports connection failures", async () => {
    const interactive = new Harness({ tty: true });
    await interactive.run(["bootstrap", "--host", "server.test"]);
    expect(interactive.calls[0]?.args).not.toContain("BatchMode=yes");

    const failed = new Harness({ connectionCode: 255 });
    const code = await failed.run(bootstrapHost);
    expect(code).toBe(255);
    expect(failed.err.join("\n")).toContain("SSH connection failed for root@server.test");
    expect(failed.remoteCommands()).toEqual(["true"]);

    const spawnFailed = new Harness({
      spawnErrorFor: (command) => (command === "ssh" ? "ssh binary missing" : undefined),
    });
    expect(await spawnFailed.run(bootstrapHost)).toBe(1);
    expect(spawnFailed.err.join("\n")).toContain("cannot run ssh: ssh binary missing");
  });

  it("reports each prerequisite failure clearly and does not copy keys", async () => {
    const cases: { name: string; probe: Partial<ProbeValues>; message: string }[] = [
      {
        name: "non-Linux",
        probe: { os: "Darwin" },
        message: "must run Linux (detected Darwin)",
      },
      {
        name: "non-root without passwordless sudo",
        probe: { uid: "1000", sudo_n: "0" },
        message: "passwordless sudo is required when connecting as non-root",
      },
      {
        name: "non-root without sudo installed",
        probe: { uid: "1000", sudo_n: "0", sudo: "0" },
        message: "sudo is not installed",
      },
      {
        name: "Docker missing",
        probe: { docker_installed: "0", docker_daemon: "0" },
        message: "Docker Engine is not installed",
      },
      {
        name: "Docker daemon stopped",
        probe: { docker_daemon: "0" },
        message: "Docker daemon is not running or not accessible",
      },
      {
        name: "curl missing",
        probe: { curl: "0" },
        message: "curl is not installed",
      },
      {
        name: "sudo missing",
        probe: { sudo: "0" },
        message: "sudo is not installed",
      },
      {
        name: "visudo missing",
        probe: { visudo: "0" },
        message: "visudo is not installed",
      },
    ];

    for (const testCase of cases) {
      const harness = new Harness({ probe: testCase.probe });
      const code = await harness.run(bootstrapHost);
      expect(code, testCase.name).toBe(1);
      expect(harness.err.join("\n"), testCase.name).toContain(testCase.message);
      if (testCase.name === "Docker missing") {
        expect(harness.err.join("\n")).toContain("Install Docker Engine first");
        expect(harness.err.join("\n")).toContain("does not install Docker automatically");
      }
      expect(harness.remoteCommands().some((command) => command.includes("mktemp"))).toBe(false);
      expect(harness.remoteCommands().some((command) => command.includes('cat > "$1"'))).toBe(
        false,
      );
      expect(harness.remoteCommands().some((command) => command.includes("bash -s -- "))).toBe(
        false,
      );
    }
  });

  it("checks prerequisites over SSH before copying and succeeds as root", async () => {
    const harness = new Harness({});
    const code = await harness.run(bootstrapHost);
    expect(code).toBe(0);
    const probeCall = harness.findSshCall("sh -s");
    expect(probeCall).toBeDefined();
    expect(probeCall?.stdio).toEqual(["pipe", "pipe", "inherit"]);
    expect(harness.stdinText(probeCall as SpawnCall)).toContain("DEPLOYER_PROBE os=");
    expect(harness.stdinText(probeCall as SpawnCall)).toContain("docker info");
    const commands = harness.remoteCommands();
    expect(commands.findIndex((command) => command === "sh -s")).toBeLessThan(
      commands.findIndex((command) => command.includes("mktemp -d")),
    );
  });

  it("runs remote bootstrap with sudo -n for non-root passwordless sudo", async () => {
    const harness = new Harness({
      probe: { uid: "1000", sudo_n: "1", sudo: "1" },
    });
    const code = await harness.run(bootstrapHost);
    expect(code).toBe(0);
    expect(harness.out.join("\n")).toContain("remote bootstrap will run with sudo -n");
    const stream = harness.findSshCall("bash -s -- ");
    expect(stream?.args.at(-1)).toMatch(/^sudo -n bash -s -- /);
  });

  it("fails if the prerequisite probe cannot return results", async () => {
    const harness = new Harness({ probeOutput: "", probeCode: 0 });
    expect(await harness.run(bootstrapHost)).toBe(1);
    expect(harness.err.join("\n")).toContain("could not read prerequisite results");

    const failed = new Harness({ probeCode: 3 });
    expect(await failed.run(bootstrapHost)).toBe(3);
    expect(failed.err.join("\n")).toContain("prerequisite check failed");
  });

  it("evaluates probe values directly", () => {
    const base: RemoteProbe = {
      os: "Linux",
      uid: "0",
      sudoN: true,
      sudo: true,
      visudo: true,
      dockerInstalled: true,
      dockerDaemon: true,
      curl: true,
    };
    expect(evaluatePrerequisites(base, "root", "server")).toEqual([]);
    expect(
      evaluatePrerequisites({ ...base, os: "Windows" }, "root", "server").join("\n"),
    ).toContain("detected Windows");
    expect(
      evaluatePrerequisites({ ...base, uid: "1000", sudoN: false }, "admin", "server").join("\n"),
    ).toContain('non-root user "admin"');
  });
});

describe("CLI bootstrap key copying, payload streaming and cleanup", () => {
  it("copies only public keys into a mode-700 temp dir and cleans up on success", async () => {
    const harness = new Harness({});
    const code = await harness.run(bootstrapHost);
    expect(code).toBe(0);

    const tempCreate = harness.findSshCall("mktemp -d");
    expect(tempCreate?.args.at(-1)).toContain("umask 077");
    expect(tempCreate?.args.at(-1)).toContain('chmod 700 "$dir"');

    const copies = harness.sshCalls().filter((call) => {
      const remote = call.args.at(-1) ?? "";
      return remote.includes('cat > "$1"');
    });
    expect(copies).toHaveLength(2);
    expect(copies[0]?.args.at(-1)).toContain(`${REMOTE_TMP}/deploy.pub`);
    expect(copies[1]?.args.at(-1)).toContain(`${REMOTE_TMP}/admin.pub`);
    expect(copies[0]?.stdio).toEqual(["pipe", "inherit", "inherit"]);
    expect(harness.stdinText(copies[0] as SpawnCall)).toBe(`${DEPLOY_PUB}\n`);
    expect(harness.stdinText(copies[1] as SpawnCall)).toBe(`${ADMIN_PUB}\n`);
    expect(harness.stdinText(copies[0] as SpawnCall)).not.toContain("PRIVATE-DEPLOY");
    expect(harness.stdinText(copies[1] as SpawnCall)).not.toContain("PRIVATE-ADMIN");

    const cleanup = harness.findSshCall("rm -rf -- ");
    expect(cleanup?.args.at(-1)).toBe(`rm -rf -- '${REMOTE_TMP}'`);
  });

  it("cleans up the remote temp dir when copying keys or bootstrap fails", async () => {
    const copyFailed = new Harness({ copyFail: "admin", copyFailCode: 7 });
    const copyCode = await copyFailed.run(bootstrapHost);
    expect(copyCode).toBe(7);
    expect(copyFailed.err.join("\n")).toContain("failed to copy admin.pub");
    expect(copyFailed.remoteCommands().some((command) => command.includes("bash -s -- "))).toBe(
      false,
    );
    expect(copyFailed.findSshCall("rm -rf -- ")?.args.at(-1)).toBe(`rm -rf -- '${REMOTE_TMP}'`);

    const streamFailed = new Harness({ streamCode: 42 });
    const streamCode = await streamFailed.run(bootstrapHost);
    expect(streamCode).toBe(42);
    expect(streamFailed.err.join("\n")).toContain("remote bootstrap failed");
    expect(streamFailed.findSshCall("rm -rf -- ")?.args.at(-1)).toBe(`rm -rf -- '${REMOTE_TMP}'`);
  });

  it("reports cleanup failures as warnings without changing success", async () => {
    const harness = new Harness({ cleanupCode: 4 });
    expect(await harness.run(bootstrapHost)).toBe(0);
    expect(harness.err.join("\n")).toContain("could not remove remote temporary directory");
  });

  it("streams the bundled payload over stdin with image/options args and remote exit code", async () => {
    const harness = new Harness({});
    const code = await harness.run([
      "bootstrap",
      "--host",
      "server.test",
      "--controller-image",
      "ghcr.io/custom/controller:1.2.3",
      "--runner-image",
      "ghcr.io/custom/runner:1.2.3",
      "--deploy-user",
      "deploy",
      "--data-dir",
      "/srv/deployer",
      "--env-name",
      "Prod EU",
      "--env-kind",
      "production",
      "--env-color",
      "#123abc",
      "--log-max-size",
      "20m",
      "--log-max-files",
      "4",
      "--storage-roots",
      "/src/data,/srv/data",
      "--swarm-advertise-addr",
      "10.1.2.3",
      "--skip-pull",
    ]);
    expect(code).toBe(0);
    const stream = harness.findSshCall("bash -s -- ");
    expect(stream).toBeDefined();
    expect(stream?.stdio).toEqual(["pipe", "inherit", "inherit"]);
    const remote = stream?.args.at(-1) ?? "";
    expect(remote).toBe(
      [
        "bash -s --",
        "'--ssh-key-file'",
        `'${REMOTE_TMP}/deploy.pub'`,
        "'--admin-ssh-key-file'",
        `'${REMOTE_TMP}/admin.pub'`,
        "'--controller-image'",
        "'ghcr.io/custom/controller:1.2.3'",
        "'--runner-image'",
        "'ghcr.io/custom/runner:1.2.3'",
        "'--user'",
        "'deploy'",
        "'--data-dir'",
        "'/srv/deployer'",
        "'--env-name'",
        "'Prod EU'",
        "'--env-kind'",
        "'production'",
        "'--env-color'",
        "'#123abc'",
        "'--log-max-size'",
        "'20m'",
        "'--log-max-files'",
        "'4'",
        "'--storage-roots'",
        "'/src/data,/srv/data'",
        "'--swarm-advertise-addr'",
        "'10.1.2.3'",
        "'--skip-pull'",
      ].join(" "),
    );
    const streamed = harness.stdinText(stream as SpawnCall);
    expect(streamed).toContain("Remote bootstrap payload for `deployer bootstrap --host <host>`");
    expect(streamed).toContain("set -euo pipefail");
    expect(streamed).not.toContain("PRIVATE-DEPLOY");
    expect(streamed).not.toContain("PRIVATE-ADMIN");
  });

  it("uses default image flags and env equivalents in the streamed remote args", async () => {
    const defaults = new Harness({});
    await defaults.run(bootstrapHost);
    const defaultRemote = defaults.findSshCall("bash -s -- ")?.args.at(-1) ?? "";
    expect(defaultRemote).toContain("'ghcr.io/etienne-dldc/deployer:latest'");
    expect(defaultRemote).toContain("'ghcr.io/etienne-dldc/deployer-runner-base:latest'");

    const fromEnv = new Harness({});
    await fromEnv.run(bootstrapHost, {
      DEPLOYER_CONTROLLER_IMAGE: "env/controller:9",
      DEPLOYER_RUNNER_IMAGE: "env/runner:9",
      DEPLOYER_ENV_NAME: "Staging EU",
      DEPLOYER_ENV_KIND: "staging",
      DEPLOYER_ENV_COLOR: "amber",
    });
    const envRemote = fromEnv.findSshCall("bash -s -- ")?.args.at(-1) ?? "";
    expect(envRemote).toContain("'env/controller:9'");
    expect(envRemote).toContain("'env/runner:9'");
    expect(envRemote).toContain("'--env-name' 'Staging EU'");
    expect(envRemote).toContain("'--env-kind' 'staging'");
    expect(envRemote).toContain("'--env-color' 'amber'");
  });

  it("shell-quotes untrusted option values and does not interpolate them", async () => {
    const harness = new Harness({});
    const tricky = "image; $(touch /tmp/pwned) 'quoted'";
    await harness.run(["bootstrap", "--host", "server.test", "--controller-image", tricky]);
    const remote = harness.findSshCall("bash -s -- ")?.args.at(-1) ?? "";
    expect(remote).toContain(`${shellQuote("--controller-image")} ${shellQuote(tricky)}`);
    expect(remote).not.toContain(`${shellQuote("--controller-image")} ${tricky}`);
    expect(remote).toContain("'image; $(touch /tmp/pwned) '\\''quoted'\\'''");
  });

  it("passes DEPLOYER_TOKEN over stdin without putting it in remote argv", async () => {
    const harness = new Harness({});
    const token = "tok'secret$(id)";
    const code = await harness.run(bootstrapHost, { DEPLOYER_TOKEN: token });
    expect(code).toBe(0);
    const stream = harness.findSshCall("bash -s -- ");
    const remote = stream?.args.at(-1) ?? "";
    expect(remote).not.toContain(token);
    expect(remote).not.toContain("DEPLOYER_TOKEN");
    const streamed = harness.stdinText(stream as SpawnCall);
    expect(streamed).toContain(`DEPLOYER_TOKEN=${shellQuote(token)}\n`);
    expect(streamed.indexOf(`DEPLOYER_TOKEN=${shellQuote(token)}`)).toBeLessThan(
      streamed.indexOf("set -euo pipefail"),
    );
  });

  it("prints CI/admin next steps without placing the admin key in CI instructions", async () => {
    const harness = new Harness({});
    const code = await harness.run(bootstrapHost);
    expect(code).toBe(0);
    const output = harness.out.join("\n");
    const lines = output.split("\n");
    const ciLines = lines.filter(
      (line) =>
        line.includes("CI") || (line.includes("DEPLOY_HOST") && !line.includes("DEPLOY_ADMIN_KEY")),
    );
    expect(ciLines.join("\n")).toContain("DEPLOY_HOST=server.test");
    expect(ciLines.join("\n")).toContain("DEPLOYER_SSH_KEY");
    expect(ciLines.join("\n")).toContain("private deploy key contents as a secret");
    expect(ciLines.join("\n")).toContain("--identity <deploy-key-file>");
    expect(ciLines.join("\n")).toContain(DEPLOY_PATH);
    expect(ciLines.join("\n")).not.toContain("DEPLOY_KEY (secret)");
    expect(ciLines.join("\n")).not.toContain("DEPLOY_KEY=<deploy-key-file>");
    expect(ciLines.join("\n")).not.toContain(ADMIN_PATH);
    expect(ciLines.join("\n")).not.toContain("DEPLOY_ADMIN_KEY");
    expect(output).toContain(
      `DEPLOY_HOST=server.test DEPLOY_KEY=${DEPLOY_PATH} npx @dldc/deployer-cli deploy artifacts/*.tgz`,
    );
    expect(output).toContain(
      `DEPLOY_HOST=server.test DEPLOY_ADMIN_KEY=${ADMIN_PATH} npx @dldc/deployer-cli secrets list`,
    );
    expect(output).toContain(
      `DEPLOY_HOST=server.test DEPLOY_ADMIN_KEY=${ADMIN_PATH} npx @dldc/deployer-cli state backups list`,
    );
    expect(output).toContain(
      `DEPLOY_HOST=server.test DEPLOY_ADMIN_KEY=${ADMIN_PATH} npx @dldc/deployer-cli state schedule show`,
    );
    expect(output).toContain("npx @dldc/deployer-cli deploy artifacts/*.tgz");
    expect(output).toContain("npx @dldc/deployer-cli redeploy");
    expect(output).toContain("point DNS at the host");
    expect(output).toContain("docker login");
  });
});
