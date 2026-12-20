import { execFile } from "node:child_process";
import { mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { extractEntries, parseTar } from "@dldc/deployer-artifact";

const exec = promisify(execFile);

const MAX_ARCHIVE_BYTES = 128 * 1024 * 1024;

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

  private async git(args: string[]): Promise<string> {
    const { stdout } = await exec("git", args, {
      cwd: this.directory,
      maxBuffer: 16 * 1024 * 1024,
    });

    return stdout;
  }
}
