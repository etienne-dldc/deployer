import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import type Docker from "dockerode";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RunTokenStore } from "../internal/tokens.ts";
import { ObsoleteStore } from "../service/obsolete.ts";
import { DeployRepository } from "./repo.ts";
import type { RunDeployContainerOptions, RunDeployContainerResult } from "./run.ts";

const runDeployContainer = vi.hoisted(() =>
  vi.fn<
    (docker: unknown, options: RunDeployContainerOptions) => Promise<RunDeployContainerResult>
  >(),
);

vi.mock("./run.ts", () => ({
  DEFAULT_RUN_TIMEOUT_MS: 120_000,
  runDeployContainer,
}));

import { createApplyService, type ApplyService } from "./apply.ts";

let directory: string;
let obsolete: ObsoleteStore;
let tokens: RunTokenStore;
let apply: ApplyService;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "deployer-apply-"));
  obsolete = new ObsoleteStore(directory);
  tokens = new RunTokenStore();
  runDeployContainer.mockReset();

  apply = createApplyService({
    docker: {} as Docker,
    rootDir: directory,
    repository: new DeployRepository(join(directory, "repo")),
    tokens,
    socketPath: join(directory, "run", "deployer.sock"),
    runnerImage: "deployer-runner-base:dev",
    obsolete,
  });
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe("apply obsolete set lifecycle", () => {
  it("commits the last staged set after a successful run", async () => {
    await obsolete.replace(["previous"]);
    runDeployContainer.mockImplementation(async (_docker, options) => {
      obsolete.setPending(options.runId, ["first"]);
      obsolete.setPending(options.runId, ["old-site", "old-site", "api-old"]);
      return { exitCode: 0, timedOut: false };
    });

    const result = await apply.apply({ tar: makePackage() });
    expect(result.status).toBe("success");
    await expect(obsolete.read()).resolves.toEqual(["api-old", "old-site"]);
    expect(obsolete.pending(result.runId)).toBeUndefined();
    expect(tokens.size).toBe(0);
  });

  it("discards staged names when the run exits non-zero", async () => {
    await obsolete.replace(["previous"]);
    runDeployContainer.mockImplementation(async (_docker, options) => {
      obsolete.setPending(options.runId, ["should-not-persist"]);
      return { exitCode: 1, timedOut: false };
    });

    const result = await apply.apply({ tar: makePackage() });
    expect(result.status).toBe("failed");
    await expect(obsolete.read()).resolves.toEqual(["previous"]);
    expect(obsolete.pending(result.runId)).toBeUndefined();
    expect(tokens.size).toBe(0);
  });

  it("discards staged names when the run times out", async () => {
    await obsolete.replace(["previous"]);
    runDeployContainer.mockImplementation(async (_docker, options) => {
      obsolete.setPending(options.runId, ["timed-out-mark"]);
      return { exitCode: null, timedOut: true };
    });

    const result = await apply.apply({ tar: makePackage() });
    expect(result.status).toBe("failed");
    expect(result.logs).toContain("timed out");
    await expect(obsolete.read()).resolves.toEqual(["previous"]);
    expect(obsolete.pending(result.runId)).toBeUndefined();
  });

  it("keeps the previous set when a successful run never calls setObsolete", async () => {
    await obsolete.replace(["previous"]);
    runDeployContainer.mockResolvedValue({ exitCode: 0, timedOut: false });

    const result = await apply.apply({ tar: makePackage() });
    expect(result.status).toBe("success");
    await expect(obsolete.read()).resolves.toEqual(["previous"]);
    expect(obsolete.pending(result.runId)).toBeUndefined();
  });
});

function makePackage(): Uint8Array {
  const manifest = {
    name: "test-deploy",
    version: "0.0.0",
    type: "module",
    main: "index.js",
    deployer: { api: 2 },
  };
  const entries = [
    { name: "package/package.json", content: `${JSON.stringify(manifest)}\n` },
    { name: "package/index.js", content: "export default async () => {};\n" },
  ];
  return new Uint8Array(gzipSync(makeTar(entries)));
}

function makeTar(entries: { name: string; content: string }[]): Buffer {
  const blocks: Buffer[] = [];

  for (const entry of entries) {
    const body = Buffer.from(entry.content);
    const header = Buffer.alloc(512);

    header.write(entry.name, 0, 100, "utf8");
    writeOctal(header, 100, 8, 0o644);
    writeOctal(header, 108, 8, 0);
    writeOctal(header, 116, 8, 0);
    writeOctal(header, 124, 12, body.length);
    writeOctal(header, 136, 12, 0);
    header.write("0", 156, 1, "utf8");
    header.write("ustar\0", 257, 6, "utf8");
    header.write("00", 263, 2, "utf8");
    writeChecksum(header);

    blocks.push(header, body);
    const padding = (512 - (body.length % 512)) % 512;
    if (padding !== 0) blocks.push(Buffer.alloc(padding));
  }

  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

function writeChecksum(header: Buffer): void {
  header.write("        ", 148, 8, "utf8");

  let checksum = 0;
  for (const byte of header) checksum += byte;

  writeOctal(header, 148, 7, checksum);
  header.write(" ", 155, 1, "utf8");
}

function writeOctal(buffer: Buffer, offset: number, length: number, value: number): void {
  buffer.write(`${value.toString(8).padStart(length - 1, "0")}\0`, offset, length, "utf8");
}
