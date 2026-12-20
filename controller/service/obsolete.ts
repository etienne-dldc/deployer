import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** State file at the controller root; separate from `services/<name>/`. */
export const SERVICES_STATE_FILENAME = "services.json";

const SERVICE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * Validate and canonicalize a to-delete list.
 *
 * Service names are Docker service names; duplicates collapse and the result
 * is sorted so persisted state and API output are deterministic.
 */
export function normalizeObsoleteNames(names: unknown): string[] {
  if (!Array.isArray(names)) {
    throw new Error("obsolete service names must be an array of strings");
  }

  const unique = new Set<string>();
  for (const name of names) {
    if (typeof name !== "string" || name.trim() === "") {
      throw new Error("obsolete service names must be non-empty strings");
    }
    if (!SERVICE_NAME.test(name)) {
      throw new Error(
        `invalid obsolete service name ${JSON.stringify(name)}; expected a Docker service name`,
      );
    }
    unique.add(name);
  }

  return [...unique].sort(compareText);
}

/**
 * Persisted set of services marked `toDelete`, plus per-run pending sets.
 *
 * A deploy run stages its last `service.setObsolete(names)` call under its run
 * id. Only the apply pipeline commits a pending set after the run succeeds, so
 * a failed or timed-out run cannot replace the persisted set. Reads and writes
 * are serialized; writes use a temp file + rename so readers never see a torn
 * file.
 */
export class ObsoleteStore {
  readonly rootDir: string;
  readonly path: string;
  #pending = new Map<string, string[]>();
  #tail: Promise<unknown> = Promise.resolve();

  constructor(rootDir: string) {
    this.rootDir = rootDir;
    this.path = join(rootDir, SERVICES_STATE_FILENAME);
  }

  /** Read the persisted set; a missing file is the empty set. */
  read(): Promise<string[]> {
    return this.#exclusive(() => this.#readDisk());
  }

  /** Replace and persist the set atomically. */
  async replace(names: unknown): Promise<string[]> {
    const normalized = normalizeObsoleteNames(names);
    return this.#exclusive(async () => {
      await this.#writeDisk(normalized);
      return [...normalized];
    });
  }

  /** Remove one name from the persisted set, if present. */
  async remove(name: string): Promise<string[]> {
    if (typeof name !== "string" || name.trim() === "") {
      throw new Error("obsolete service name must be a non-empty string");
    }
    return this.#exclusive(async () => {
      const current = await this.#readDisk();
      if (!current.includes(name)) return current;
      const next = current.filter((candidate) => candidate !== name);
      await this.#writeDisk(next);
      return next;
    });
  }

  /** Stage the last setObsolete call for a run in memory. */
  setPending(runId: string, names: unknown): void {
    if (typeof runId !== "string" || runId === "") {
      throw new Error("run id must be a non-empty string");
    }
    this.#pending.set(runId, normalizeObsoleteNames(names));
  }

  /** Inspect a run's pending set without changing it. */
  pending(runId: string): string[] | undefined {
    const names = this.#pending.get(runId);
    return names === undefined ? undefined : [...names];
  }

  /**
   * Persist a run's staged set and clear it. Runs that never called
   * setObsolete return false and leave the previous persisted set untouched.
   */
  commitPending(runId: string): Promise<boolean> {
    return this.#exclusive(async () => {
      const names = this.#pending.get(runId);
      if (names === undefined) return false;
      await this.#writeDisk(names);
      this.#pending.delete(runId);
      return true;
    });
  }

  /** Drop a run's staged set without persisting it. */
  discardPending(runId: string): void {
    this.#pending.delete(runId);
  }

  #exclusive<T>(task: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(task, task);
    this.#tail = result.catch(() => undefined);
    return result;
  }

  async #readDisk(): Promise<string[]> {
    let content: string;
    try {
      content = await readFile(this.path, "utf8");
    } catch (error) {
      if (isNotFound(error)) return [];
      throw error;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch {
      throw new Error(`obsolete set ${this.path} is not valid JSON`);
    }

    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error(`obsolete set ${this.path} must contain a {"obsolete": [...]} object`);
    }
    const record = parsed as Record<string, unknown>;
    if (!Array.isArray(record.obsolete)) {
      throw new Error(`obsolete set ${this.path} must contain an "obsolete" array`);
    }
    try {
      return normalizeObsoleteNames(record.obsolete);
    } catch (error) {
      throw new Error(`invalid obsolete set ${this.path}: ${errorMessage(error)}`);
    }
  }

  async #writeDisk(names: string[]): Promise<void> {
    await mkdir(this.rootDir, { recursive: true, mode: 0o700 });
    const temp = join(this.rootDir, `.${SERVICES_STATE_FILENAME}.${randomUUID()}.tmp`);
    try {
      await writeFile(temp, `${JSON.stringify({ obsolete: names }, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      await chmod(temp, 0o600);
      await rename(temp, this.path);
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
  }
}

function isNotFound(error: unknown): boolean {
  return (
    typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT"
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
