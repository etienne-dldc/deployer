import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

/**
 * Configuration for one versioned JSON state file.
 *
 * The helper owns the shared persistence rules used by controller stores:
 * missing-file defaults, JSON/version/unknown-field validation, serialized
 * operations, and atomic temp-file + rename writes with `0600` permissions.
 * Each store supplies only its schema parsing and serialization.
 */
export interface DurableJsonFileOptions<T> {
  /** Directory containing the file; created on first write with mode `0700`. */
  directory: string;
  /** File name inside `directory`. */
  filename: string;
  /** Human-readable label used in validation errors, e.g. `"backup state"`. */
  label: string;
  /** Version stored at the document top level. */
  version: number;
  /** Top-level fields allowed beside `version`. */
  fields: readonly string[];
  /** Value returned when the file does not exist yet. */
  empty: () => T;
  /** Build the store's domain validation error. */
  createError: (message: string) => Error;
  /** Validate and parse the already-versioned document. */
  parse: (document: Record<string, unknown>, context: { path: string }) => T;
  /** Return the document fields (without `version`) to persist. */
  serialize: (value: T) => Record<string, unknown>;
}

/**
 * A small durable JSON document backed by a single file.
 *
 * Every operation is serialized through one queue so concurrent readers and
 * read-modify-write updates never interleave. Writes atomically replace the
 * target via a temporary file and `rename`, and readers never observe torn
 * JSON. A missing file is not an error and does not create anything until the
 * first write.
 */
export class DurableJsonFile<T> {
  readonly directory: string;
  readonly path: string;
  readonly #options: DurableJsonFileOptions<T>;
  #tail: Promise<unknown> = Promise.resolve();

  constructor(options: DurableJsonFileOptions<T>) {
    this.#options = options;
    this.directory = options.directory;
    this.path = join(options.directory, options.filename);
  }

  /** Read the current value, or the configured empty value when missing. */
  read(): Promise<T> {
    return this.#exclusive(() => this.#readDisk());
  }

  /** Atomically replace the persisted value. */
  write(value: T): Promise<void> {
    return this.#exclusive(() => this.#writeDisk(value));
  }

  /**
   * Serialized read-modify-write. Returning the same value reference skips
   * rewriting the file, so no-op updates (such as deleting a missing key) do
   * not create or touch the state file.
   */
  update(updater: (current: T) => T | Promise<T>): Promise<T> {
    return this.#exclusive(async () => {
      const current = await this.#readDisk();
      const next = await updater(current);
      if (!Object.is(next, current)) {
        await this.#writeDisk(next);
      }
      return next;
    });
  }

  #exclusive<R>(task: () => Promise<R>): Promise<R> {
    const result = this.#tail.then(task, task);
    this.#tail = result.catch(() => undefined);
    return result;
  }

  async #readDisk(): Promise<T> {
    let content: string;
    try {
      content = await readFile(this.path, "utf8");
    } catch (error) {
      if (isNotFound(error)) return this.#options.empty();
      throw error;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch {
      throw this.#options.createError(`${this.#options.label} ${this.path} is not valid JSON`);
    }

    if (!isRecord(parsed)) {
      throw this.#options.createError(`${this.#options.label} ${this.path} must be a JSON object`);
    }

    for (const field of Object.keys(parsed)) {
      if (field !== "version" && !this.#options.fields.includes(field)) {
        throw this.#options.createError(
          `${this.#options.label} ${this.path}: unknown field ${JSON.stringify(field)}`,
        );
      }
    }

    if (parsed.version !== this.#options.version) {
      throw this.#options.createError(
        `${this.#options.label} ${this.path} has unsupported version ${JSON.stringify(parsed.version)}; expected ${String(this.#options.version)}`,
      );
    }

    return this.#options.parse(parsed, { path: this.path });
  }

  async #writeDisk(value: T): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const document = {
      version: this.#options.version,
      ...this.#options.serialize(value),
    };
    const temp = join(this.directory, `.${basename(this.path)}.${randomUUID()}.tmp`);
    try {
      await writeFile(temp, `${JSON.stringify(document, null, 2)}\n`, {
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNotFound(error: unknown): boolean {
  return (
    typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT"
  );
}
