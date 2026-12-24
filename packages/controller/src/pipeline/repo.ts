import { execFile, spawn } from "node:child_process";
import { mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { extractEntries, parseTar } from "@dldc/deployer-artifact";

const exec = promisify(execFile);

const MAX_ARCHIVE_BYTES = 128 * 1024 * 1024;

export interface CompactHistoryOptions {
  /** Number of newest first-parent commits to preserve. */
  keepCount: number;
}

export interface CompactHistoryResult {
  compacted: boolean;
  commitsBefore: number;
  commitsAfter: number;
  head: string | null;
}

/**
 * The single deploy repository.
 *
 * `git log` is the deployment history and the debugging UI: every apply becomes
 * a commit, and the image is built from `git archive <commit>` so what runs is
 * exactly what is recorded.
 */
export class DeployRepository {
  constructor(readonly directory: string) {}

  async ensure(): Promise<void> {
    await mkdir(this.directory, { recursive: true });
    if (!(await this.hasGitDirectory())) {
      await this.git(["init", "-q"]);
    }
    await this.git(["config", "user.name", "deployer"]);
    await this.git(["config", "user.email", "deployer@localhost"]);
    await this.git(["config", "commit.gpgsign", "false"]);
    await this.git(["config", "core.autocrlf", "false"]);
  }

  /**
   * Replace the worktree with the extracted archive, commit it (even when
   * nothing changed) and return the commit sha.
   */
  async commitWorktree(
    extract: (directory: string) => Promise<void>,
    message: string,
  ): Promise<string> {
    await this.ensure();
    await this.clearWorktree();
    await extract(this.directory);

    await this.git(["add", "-A"]);
    await this.git(["commit", "-q", "--allow-empty", "-m", message]);

    return (await this.git(["rev-parse", "HEAD"])).trim();
  }

  /**
   * Rewrite the first-parent history to keep only the newest `keepCount`
   * commits, preserving each kept commit's tree, message and author/committer
   * metadata. The worktree is left untouched; old objects are pruned by
   * expiring reflogs and running gc. Commit SHAs change because parent links
   * change.
   */
  async compactHistory(options: CompactHistoryOptions): Promise<CompactHistoryResult> {
    if (!Number.isInteger(options.keepCount) || options.keepCount < 1) {
      throw new Error("compactHistory keepCount must be a positive integer");
    }
    if (!(await this.hasGitDirectory())) {
      return { compacted: false, commitsBefore: 0, commitsAfter: 0, head: null };
    }
    const oldHead = await this.headCommit();
    if (oldHead === null) {
      return { compacted: false, commitsBefore: 0, commitsAfter: 0, head: null };
    }

    const rawCommits = (await this.git(["rev-list", "--first-parent", oldHead]))
      .trim()
      .split("\n")
      .filter((line) => line !== "");
    const commitsBefore = rawCommits.length;
    if (commitsBefore <= options.keepCount) {
      return {
        compacted: false,
        commitsBefore,
        commitsAfter: commitsBefore,
        head: oldHead,
      };
    }

    const kept = rawCommits.slice(0, options.keepCount);
    let parent: string | undefined;
    let newHead: string | undefined;
    for (const original of [...kept].reverse()) {
      const tree = (await this.git(["rev-parse", `${original}^{tree}`])).trim();
      const metadata = await this.readCommitMetadata(original);
      const args = ["commit-tree", tree];
      if (parent !== undefined) args.push("-p", parent);
      args.push("-F", "-");
      const newCommit = (await this.gitWithInput(args, metadata.message, metadata.env)).trim();
      parent = newCommit;
      newHead = newCommit;
    }

    if (newHead === undefined) {
      return {
        compacted: false,
        commitsBefore,
        commitsAfter: commitsBefore,
        head: oldHead,
      };
    }

    await this.git(["update-ref", "HEAD", newHead, oldHead]);
    await this.git(["reflog", "expire", "--expire=now", "--all"]);
    await this.git(["gc", "--prune=now", "--quiet"]);
    return {
      compacted: true,
      commitsBefore,
      commitsAfter: kept.length,
      head: newHead,
    };
  }

  /** The current history head, or null when no package has been committed. */
  async headCommit(): Promise<string | null> {
    if (!(await this.hasGitDirectory())) return null;
    try {
      return (await this.git(["rev-parse", "--verify", "HEAD"])).trim();
    } catch {
      return null;
    }
  }

  async hasHistory(): Promise<boolean> {
    return (await this.headCommit()) !== null;
  }

  /**
   * Record a new commit with the exact tree of `HEAD` (for a redeploy) and
   * return its sha. The repository must already have history.
   */
  async commitEmpty(message: string): Promise<string> {
    await this.ensure();
    const head = await this.headCommit();
    if (head === null) {
      throw new Error("cannot create a commit without deploy history");
    }

    const tree = (await this.git(["rev-parse", `${head}^{tree}`])).trim();
    const commit = (await this.git(["commit-tree", tree, "-p", head, "-m", message])).trim();
    await this.git(["update-ref", "HEAD", commit]);
    return commit;
  }

  /** Read a file from `commit`, or null when it is not in the committed tree. */
  async show(commit: string, path: string): Promise<string | null> {
    try {
      return await this.git(["show", `${commit}:${path}`]);
    } catch {
      return null;
    }
  }

  /** The build context: the repository exactly as of `commit`. */
  async archive(commit: string): Promise<Buffer> {
    const { stdout } = await exec("git", ["archive", "--format=tar", commit], {
      cwd: this.directory,
      encoding: "buffer",
      maxBuffer: MAX_ARCHIVE_BYTES,
    });

    return Buffer.from(stdout);
  }

  /** Extract the tree of `commit` into `destination`. */
  async extract(commit: string, destination: string): Promise<void> {
    const archive = await this.archive(commit);
    await mkdir(destination, { recursive: true, mode: 0o755 });
    await extractEntries(parseTar(archive), destination);
  }

  private async hasGitDirectory(): Promise<boolean> {
    try {
      await readdir(join(this.directory, ".git"));
      return true;
    } catch {
      return false;
    }
  }

  private async clearWorktree(): Promise<void> {
    const entries = await readdir(this.directory, { withFileTypes: true });
    await Promise.all(
      entries
        .filter((entry) => entry.name !== ".git")
        .map((entry) => rm(join(this.directory, entry.name), { recursive: true, force: true })),
    );
  }

  private async readCommitMetadata(commit: string): Promise<{
    message: string;
    env: Record<string, string>;
  }> {
    const raw = await this.git(["cat-file", "commit", commit]);
    const separator = raw.indexOf("\n\n");
    const message = separator === -1 ? "" : raw.slice(separator + 2);
    const fields = (
      await this.git(["show", "-s", "--format=%an%x00%ae%x00%aI%x00%cn%x00%ce%x00%cI", commit])
    )
      .replace(/\n$/, "")
      .split("\0");
    if (fields.length < 6) {
      throw new Error(`cannot read commit metadata for ${commit}`);
    }
    return {
      message,
      env: {
        GIT_AUTHOR_NAME: fields[0]!,
        GIT_AUTHOR_EMAIL: fields[1]!,
        GIT_AUTHOR_DATE: fields[2]!,
        GIT_COMMITTER_NAME: fields[3]!,
        GIT_COMMITTER_EMAIL: fields[4]!,
        GIT_COMMITTER_DATE: fields[5]!,
      },
    };
  }

  private gitWithInput(
    args: string[],
    input: string,
    env: Record<string, string>,
  ): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn("git", args, {
        cwd: this.directory,
        env: { ...process.env, ...env },
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk: string) => {
        stderr += chunk;
      });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code === 0) resolve(stdout);
        else reject(new Error(`git ${args[0] ?? ""} failed: ${stderr.trim()}`));
      });
      child.stdin.end(input, "utf8");
    });
  }

  private async git(args: string[]): Promise<string> {
    const { stdout } = await exec("git", args, {
      cwd: this.directory,
      maxBuffer: 16 * 1024 * 1024,
    });

    return stdout;
  }
}
