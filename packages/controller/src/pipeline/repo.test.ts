import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { extractEntries, parseTar } from "@dldc/deployer-artifact";
import { DeployRepository } from "./repo.ts";

const exec = promisify(execFile);

let directory: string;
let repository: DeployRepository;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "deployer-repo-"));
  repository = new DeployRepository(join(directory, "repo"));
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

async function readCommit(commit: string): Promise<Record<string, string>> {
  const destination = join(directory, `archive-${commit.slice(0, 7)}`);
  await mkdir(destination, { recursive: true });
  await extractEntries(parseTar(await repository.archive(commit)), destination);

  const files: Record<string, string> = {};
  for (const name of await readdir(destination)) {
    files[name] = await readFile(join(destination, name), "utf8");
  }
  return files;
}

describe("DeployRepository", () => {
  it("commits the extracted worktree", async () => {
    const sha = await repository.commitWorktree(async (target) => {
      await writeFile(join(target, "index.js"), "first\n");
    }, "first deploy");

    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    await expect(readCommit(sha)).resolves.toEqual({ "index.js": "first\n" });
  });

  it("replaces the worktree instead of merging it", async () => {
    await repository.commitWorktree(async (target) => {
      await writeFile(join(target, "old.js"), "old\n");
    }, "first");

    const sha = await repository.commitWorktree(async (target) => {
      await writeFile(join(target, "new.js"), "new\n");
    }, "second");

    await expect(readCommit(sha)).resolves.toEqual({ "new.js": "new\n" });
  });

  it("records a commit even when nothing changed", async () => {
    const first = await repository.commitWorktree(async (target) => {
      await writeFile(join(target, "index.js"), "same\n");
    }, "first");

    const second = await repository.commitWorktree(async (target) => {
      await writeFile(join(target, "index.js"), "same\n");
    }, "second");

    expect(second).not.toBe(first);
    await expect(readCommit(second)).resolves.toEqual({ "index.js": "same\n" });
  });

  it("archives the committed tree, not the worktree", async () => {
    const sha = await repository.commitWorktree(async (target) => {
      await writeFile(join(target, "index.js"), "committed\n");
    }, "first");

    await writeFile(join(repository.directory, "index.js"), "dirty\n");

    await expect(readCommit(sha)).resolves.toEqual({ "index.js": "committed\n" });
  });

  it("reports no history on a fresh repository", async () => {
    await expect(repository.headCommit()).resolves.toBeNull();
    await expect(repository.hasHistory()).resolves.toBe(false);
    await expect(repository.commitEmpty("redeploy")).rejects.toThrow(/without deploy history/);
  });

  it("creates an empty redeploy commit with the same tree and message", async () => {
    const first = await repository.commitWorktree(async (target) => {
      await writeFile(join(target, "index.js"), "same\n");
    }, "first deploy");

    await expect(repository.headCommit()).resolves.toBe(first);
    await expect(repository.hasHistory()).resolves.toBe(true);

    // Even a staged worktree change must not leak into the redeploy tree.
    await writeFile(join(repository.directory, "index.js"), "dirty\n");
    await exec("git", ["add", "index.js"], { cwd: repository.directory });

    const second = await repository.commitEmpty("hourly image refresh");
    expect(second).not.toBe(first);
    await expect(repository.headCommit()).resolves.toBe(second);
    await expect(readCommit(second)).resolves.toEqual({ "index.js": "same\n" });

    const { stdout } = await exec("git", ["log", "-1", "--format=%s"], {
      cwd: repository.directory,
    });
    expect(stdout.trim()).toBe("hourly image refresh");
  });

  it("reads a committed file and returns null when it is absent", async () => {
    const sha = await repository.commitWorktree(async (target) => {
      await writeFile(join(target, "package.json"), '{"name":"demo"}\n');
    }, "first");

    await expect(repository.show(sha, "package.json")).resolves.toBe('{"name":"demo"}\n');
    await expect(repository.show(sha, "missing.txt")).resolves.toBeNull();
  });

  it("extracts a committed tree into a destination directory", async () => {
    const sha = await repository.commitWorktree(async (target) => {
      await mkdir(join(target, "nested"), { recursive: true });
      await writeFile(join(target, "index.js"), "entry\n");
      await writeFile(join(target, "nested", "asset.txt"), "asset\n");
    }, "first");

    const destination = join(directory, "extracted");
    await repository.extract(sha, destination);

    await expect(readFile(join(destination, "index.js"), "utf8")).resolves.toBe("entry\n");
    await expect(readFile(join(destination, "nested", "asset.txt"), "utf8")).resolves.toBe(
      "asset\n",
    );
  });

  it("compacts history to the newest kept commits while preserving trees, messages and worktree", async () => {
    const commits: string[] = [];
    for (let index = 1; index <= 5; index += 1) {
      const sha = await repository.commitWorktree(async (target) => {
        await writeFile(join(target, "package.json"), `{"name":"demo","version":"${index}"}\n`);
        await writeFile(join(target, "index.js"), `console.log(${index});\n`);
      }, `deploy ${index}`);
      commits.push(sha);
    }

    const result = await repository.compactHistory({ keepCount: 2 });
    expect(result.compacted).toBe(true);
    expect(result.commitsBefore).toBe(5);
    expect(result.commitsAfter).toBe(2);
    expect(result.head).not.toBe(commits[4]);

    const { stdout: log } = await exec("git", ["log", "--first-parent", "--format=%s", "HEAD"], {
      cwd: repository.directory,
    });
    expect(log.trim().split("\n")).toEqual(["deploy 5", "deploy 4"]);

    const head = await repository.headCommit();
    expect(head).toBe(result.head);
    await expect(repository.show(head!, "package.json")).resolves.toBe(
      '{"name":"demo","version":"5"}\n',
    );
    await expect(repository.show(head!, "index.js")).resolves.toBe("console.log(5);\n");
    await expect(readFile(join(repository.directory, "package.json"), "utf8")).resolves.toBe(
      '{"name":"demo","version":"5"}\n',
    );
    await expect(readFile(join(repository.directory, "index.js"), "utf8")).resolves.toBe(
      "console.log(5);\n",
    );
    const { stdout: status } = await exec("git", ["status", "--porcelain"], {
      cwd: repository.directory,
    });
    expect(status).toBe("");

    // Old commits are pruned and unreachable.
    for (const old of commits.slice(0, 3)) {
      await expect(
        exec("git", ["cat-file", "-e", `${old}^{commit}`], {
          cwd: repository.directory,
        }),
      ).rejects.toThrow();
    }

    // The compacted repo still works for new commits and archives.
    const next = await repository.commitWorktree(async (target) => {
      await writeFile(join(target, "package.json"), '{"name":"demo","version":"6"}\n');
    }, "deploy 6");
    const { stdout: count } = await exec("git", ["rev-list", "--count", "HEAD"], {
      cwd: repository.directory,
    });
    expect(count.trim()).toBe("3");
    await expect(readCommit(next)).resolves.toEqual({
      "package.json": '{"name":"demo","version":"6"}\n',
    });
  });

  it("is a no-op when history is at or below the keep count", async () => {
    for (let index = 1; index <= 2; index += 1) {
      await repository.commitWorktree(async (target) => {
        await writeFile(join(target, "index.js"), `${index}\n`);
      }, `deploy ${index}`);
    }
    const head = await repository.headCommit();
    const result = await repository.compactHistory({ keepCount: 2 });
    expect(result).toEqual({
      compacted: false,
      commitsBefore: 2,
      commitsAfter: 2,
      head,
    });
    await expect(repository.headCommit()).resolves.toBe(head);

    await expect(repository.compactHistory({ keepCount: 0 })).rejects.toThrow(/keepCount/);
  });

  it("treats a fresh or missing repository as a compaction no-op", async () => {
    await expect(repository.compactHistory({ keepCount: 1 })).resolves.toEqual({
      compacted: false,
      commitsBefore: 0,
      commitsAfter: 0,
      head: null,
    });
    await repository.ensure();
    await expect(repository.compactHistory({ keepCount: 1 })).resolves.toEqual({
      compacted: false,
      commitsBefore: 0,
      commitsAfter: 0,
      head: null,
    });
  });
});
