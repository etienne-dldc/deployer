import { createHash, randomUUID } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join, posix } from "node:path";
import type { ServiceConfig, ServiceFile } from "../../sdk/graph.ts";

export const MAX_SERVICE_FILE_BYTES = 256 * 1024;
export const MAX_SERVICE_FILES_TOTAL_BYTES = 1024 * 1024;
export const DEFAULT_SERVICE_FILE_MODE = 0o644;
export const SERVICE_FILE_METADATA_NAME = "meta.json";

const SAFE_SERVICE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SAFE_BASENAME = /^(?!\.{1,2}$)[A-Za-z0-9._@+-]+$/;
const SAFE_STORED_FILENAME = /^(?!\.{1,2}$)[A-Za-z0-9._@+-]+$/;

export interface ServiceFileMount {
  target: string;
  source: string;
}

export interface ServiceFileMetadata {
  filename: string;
  /** Only stored when the declaration included an explicit mode. */
  mode?: number;
}

export interface ServiceFilesMetadata {
  /** Container target path -> host filename inside the service's files dir. */
  files: Record<string, ServiceFileMetadata>;
  reload?: string[];
}

export interface ValidatedServiceFile {
  target: string;
  content: string;
  /** Declared mode, if any (undefined when omitted). */
  mode?: number;
  /** Mode used for the host file on disk. */
  hostMode: number;
  filename: string;
}

export interface StoredServiceFiles {
  files: ServiceFile[];
  reload?: string[];
}

/**
 * Validate a service name before using it as a path component.
 *
 * Service names are user input in a file path (`services/<name>`), so reject
 * separators, traversal and leading punctuation instead of trusting Docker's
 * validation to happen first.
 */
export function assertSafeServiceName(name: string): void {
  if (!SAFE_SERVICE_NAME.test(name)) {
    throw new Error(
      `invalid service name ${JSON.stringify(name)}; expected ${SAFE_SERVICE_NAME.source}`,
    );
  }
}

export function serviceDirectory(rootDir: string, name: string): string {
  assertSafeServiceName(name);
  return join(rootDir, "services", name);
}

export function serviceFilesDirectory(rootDir: string, name: string): string {
  return join(serviceDirectory(rootDir, name), "files");
}

export function serviceMetadataPath(rootDir: string, name: string): string {
  return join(serviceDirectory(rootDir, name), SERVICE_FILE_METADATA_NAME);
}

/** Stable host filename for a container target; different targets never collide. */
export function serviceFileHostName(target: string): string {
  const hash = createHash("sha256").update(target).digest("hex");
  const basename = posix.basename(target);
  return `${hash}-${basename}`;
}

export function serviceFileHostPath(rootDir: string, name: string, target: string): string {
  return join(serviceFilesDirectory(rootDir, name), serviceFileHostName(target));
}

export function validateServiceFiles(files: ServiceFile[] | undefined): ValidatedServiceFile[] {
  if (files === undefined) return [];
  if (!Array.isArray(files)) {
    throw new Error("service files must be an array");
  }

  const seen = new Set<string>();
  const validated: ValidatedServiceFile[] = [];
  let totalBytes = 0;

  for (const file of files) {
    if (typeof file !== "object" || file === null) {
      throw new Error("service file must be an object");
    }
    assertValidTarget(file.target);
    if (seen.has(file.target)) {
      throw new Error(`duplicate service file target ${JSON.stringify(file.target)}`);
    }
    seen.add(file.target);

    if (typeof file.content !== "string") {
      throw new Error(`service file ${file.target}: content must be a string`);
    }
    if (file.content.includes("\0")) {
      throw new Error(`service file ${file.target}: content must not contain NUL bytes`);
    }

    const bytes = Buffer.byteLength(file.content, "utf8");
    if (bytes > MAX_SERVICE_FILE_BYTES) {
      throw new Error(
        `service file ${file.target}: content exceeds ${String(MAX_SERVICE_FILE_BYTES)} bytes`,
      );
    }
    totalBytes += bytes;
    if (totalBytes > MAX_SERVICE_FILES_TOTAL_BYTES) {
      throw new Error(
        `service files exceed ${String(MAX_SERVICE_FILES_TOTAL_BYTES)} bytes in total`,
      );
    }

    let mode: number | undefined;
    if (file.mode !== undefined) {
      if (
        typeof file.mode !== "number" ||
        !Number.isInteger(file.mode) ||
        file.mode < 0 ||
        file.mode > 0o777
      ) {
        throw new Error(
          `service file ${file.target}: mode must be an integer between 0 and ${String(0o777)}`,
        );
      }
      mode = file.mode;
    }

    validated.push({
      target: file.target,
      content: file.content,
      ...(mode === undefined ? {} : { mode }),
      hostMode: mode ?? DEFAULT_SERVICE_FILE_MODE,
      filename: serviceFileHostName(file.target),
    });
  }

  return validated;
}

function normalizeReload(reload: string[] | undefined): string[] | undefined {
  if (reload === undefined) return undefined;
  if (!Array.isArray(reload)) {
    throw new Error("service reload must be an array of strings");
  }
  for (const part of reload) {
    if (typeof part !== "string") {
      throw new Error("service reload must be an array of strings");
    }
  }
  return reload.length === 0 ? undefined : [...reload];
}

/**
 * Controller-owned service config files and their metadata.
 *
 * Metadata is stored separately from the files directory so inspect/list can
 * merge the original `files` and `reload` back into a Swarm config without
 * putting file content (or reload commands) in labels.
 */
export class ServiceFileStore {
  readonly rootDir: string;

  constructor(rootDir: string) {
    this.rootDir = rootDir;
  }

  directory(name: string): string {
    return serviceDirectory(this.rootDir, name);
  }

  filesDirectory(name: string): string {
    return serviceFilesDirectory(this.rootDir, name);
  }

  metadataPath(name: string): string {
    return serviceMetadataPath(this.rootDir, name);
  }

  /** Read metadata only; never creates directories or files. */
  async readMetadata(name: string): Promise<ServiceFilesMetadata | undefined> {
    assertSafeServiceName(name);
    let content: string;
    try {
      content = await readFile(this.metadataPath(name), "utf8");
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw error;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch {
      throw new Error(`service "${name}" files metadata is not valid JSON`);
    }
    return parseMetadata(parsed, name);
  }

  /** Read and merge files content and reload from disk; never writes. */
  async read(name: string): Promise<StoredServiceFiles> {
    assertSafeServiceName(name);
    const metadata = await this.readMetadata(name);
    if (metadata === undefined) return { files: [] };
    return this.readFiles(name, metadata);
  }

  /** Merge stored files/reload into a config returned by fromSwarm. */
  async mergeConfig(name: string, config: ServiceConfig): Promise<ServiceConfig> {
    assertSafeServiceName(name);
    const metadata = await this.readMetadata(name);
    if (metadata === undefined) return config;

    const stored = await this.readFiles(name, metadata);
    const merged: ServiceConfig = { ...config };
    if (stored.files.length > 0) merged.files = stored.files;
    else delete merged.files;
    if (stored.reload === undefined) delete merged.reload;
    else merged.reload = stored.reload;
    return merged;
  }

  /**
   * Validate and persist the files/reload for a service.
   *
   * Existing files at the same stable path are rewritten in place so their
   * inode (and therefore a running task's bind mount) stays valid. Stale files
   * are removed only when the declared target set changes or is emptied.
   */
  async write(
    name: string,
    files: ServiceFile[] | undefined,
    reload: string[] | undefined,
  ): Promise<ServiceFileMount[]> {
    assertSafeServiceName(name);
    const validated = validateServiceFiles(files);
    const normalizedReload = normalizeReload(reload);

    const previous = await this.readMetadata(name);

    if (validated.length === 0 && normalizedReload === undefined) {
      await rm(this.directory(name), { recursive: true, force: true });
      return [];
    }

    const directory = this.directory(name);
    const filesDir = this.filesDirectory(name);
    await mkdir(directory, { recursive: true, mode: 0o700 });

    if (validated.length > 0) {
      await mkdir(filesDir, { recursive: true, mode: 0o700 });
    }

    for (const file of validated) {
      await rewriteFileInPlace(join(filesDir, file.filename), file.content, file.hostMode);
    }

    const previousTargets = previous === undefined ? [] : Object.keys(previous.files);
    const currentTargets = new Set(validated.map((file) => file.target));
    const targetSetChanged =
      previousTargets.length !== currentTargets.size ||
      previousTargets.some((target) => !currentTargets.has(target));

    const currentFilenames = new Set(validated.map((file) => file.filename));
    if (targetSetChanged) {
      if (previous !== undefined) {
        for (const [target, entry] of Object.entries(previous.files)) {
          if (!currentTargets.has(target) && !currentFilenames.has(entry.filename)) {
            await rm(join(filesDir, entry.filename), { force: true });
          }
        }
      }
      if (validated.length === 0) {
        await rm(filesDir, { recursive: true, force: true });
      } else {
        await removeStaleFiles(filesDir, currentFilenames);
      }
    }

    const metadata = buildMetadata(validated, normalizedReload);
    await writeMetadataAtomic(this.metadataPath(name), metadata);

    return validated.map((file) => ({
      target: file.target,
      source: join(filesDir, file.filename),
    }));
  }

  /** Remove all controller-owned files and metadata for a service. */
  async remove(name: string): Promise<void> {
    assertSafeServiceName(name);
    await rm(this.directory(name), { recursive: true, force: true });
  }

  private async readFiles(
    name: string,
    metadata: ServiceFilesMetadata,
  ): Promise<StoredServiceFiles> {
    const files: ServiceFile[] = [];
    const targets = Object.keys(metadata.files).sort(compareText);

    for (const target of targets) {
      const entry = metadata.files[target]!;
      const hostPath = join(this.filesDirectory(name), entry.filename);
      let content: string;
      try {
        content = await readFile(hostPath, "utf8");
      } catch (error) {
        if (isNotFound(error)) {
          throw new Error(
            `service "${name}" file ${target} is missing from ${JSON.stringify(hostPath)}`,
          );
        }
        throw error;
      }
      files.push({
        target,
        content,
        ...(entry.mode === undefined ? {} : { mode: entry.mode }),
      });
    }

    return {
      files,
      ...(metadata.reload === undefined ? {} : { reload: [...metadata.reload] }),
    };
  }
}

function assertValidTarget(target: string): void {
  if (typeof target !== "string" || target.length === 0) {
    throw new Error("service file target must be an absolute container path");
  }
  if (!target.startsWith("/")) {
    throw new Error(
      `service file target must be an absolute container path (got ${JSON.stringify(target)})`,
    );
  }
  if (target.includes("\0") || target.includes("\\")) {
    throw new Error(`service file target contains unsafe characters: ${JSON.stringify(target)}`);
  }
  const segments = target.split("/");
  if (
    segments.length < 2 ||
    segments.slice(1).some((segment) => segment === "" || segment === "." || segment === "..")
  ) {
    throw new Error(
      `service file target must be a normalized absolute path: ${JSON.stringify(target)}`,
    );
  }
  const basename = segments[segments.length - 1]!;
  if (!SAFE_BASENAME.test(basename)) {
    throw new Error(`service file target has an unsafe basename: ${JSON.stringify(target)}`);
  }
}

function parseMetadata(value: unknown, name: string): ServiceFilesMetadata {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`service "${name}" files metadata must be an object`);
  }
  const record = value as Record<string, unknown>;
  const rawFiles = record.files;
  if (typeof rawFiles !== "object" || rawFiles === null || Array.isArray(rawFiles)) {
    throw new Error(`service "${name}" files metadata must contain a files object`);
  }

  const files: Record<string, ServiceFileMetadata> = {};
  for (const [target, rawEntry] of Object.entries(rawFiles)) {
    assertValidTarget(target);
    if (typeof rawEntry !== "object" || rawEntry === null || Array.isArray(rawEntry)) {
      throw new Error(`service "${name}" files metadata entry for ${target} must be an object`);
    }
    const entry = rawEntry as Record<string, unknown>;
    if (typeof entry.filename !== "string" || !SAFE_STORED_FILENAME.test(entry.filename)) {
      throw new Error(`service "${name}" files metadata for ${target} has an unsafe filename`);
    }
    if (entry.mode !== undefined) {
      if (
        typeof entry.mode !== "number" ||
        !Number.isInteger(entry.mode) ||
        entry.mode < 0 ||
        entry.mode > 0o777
      ) {
        throw new Error(`service "${name}" files metadata for ${target} has an invalid mode`);
      }
      files[target] = { filename: entry.filename, mode: entry.mode };
    } else {
      files[target] = { filename: entry.filename };
    }
  }

  let reload: string[] | undefined;
  if (record.reload !== undefined) {
    if (
      !Array.isArray(record.reload) ||
      !record.reload.every((part): part is string => typeof part === "string")
    ) {
      throw new Error(`service "${name}" files metadata has an invalid reload command`);
    }
    if (record.reload.length > 0) reload = [...record.reload];
  }

  return {
    files,
    ...(reload === undefined ? {} : { reload }),
  };
}

function buildMetadata(
  validated: ValidatedServiceFile[],
  reload: string[] | undefined,
): ServiceFilesMetadata {
  const files: Record<string, ServiceFileMetadata> = {};
  for (const file of [...validated].sort((a, b) => compareText(a.target, b.target))) {
    files[file.target] = {
      filename: file.filename,
      ...(file.mode === undefined ? {} : { mode: file.mode }),
    };
  }
  return {
    files,
    ...(reload === undefined ? {} : { reload }),
  };
}

async function writeMetadataAtomic(target: string, metadata: ServiceFilesMetadata): Promise<void> {
  const temp = `${target}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, `${JSON.stringify(metadata, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    await chmod(temp, 0o600);
    await rename(temp, target);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function rewriteFileInPlace(target: string, content: string, mode: number): Promise<void> {
  let exists = false;
  try {
    const info = await lstat(target);
    if (!info.isFile()) {
      throw new Error(`service file path is not a regular file: ${target}`);
    }
    exists = true;
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }

  if (exists) {
    // Make sure a previously declared read-only mode (0400/0000) does not stop
    // the controller from opening its own file for writing.
    await chmod(target, mode | 0o200);
    const handle = await open(target, "w");
    try {
      await handle.truncate(0);
      await handle.writeFile(content, "utf8");
    } finally {
      await handle.close();
    }
    await chmod(target, mode);
    return;
  }

  const temp = `${target}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, content, { encoding: "utf8", mode });
    await chmod(temp, mode);
    await rename(temp, target);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function removeStaleFiles(filesDir: string, currentFilenames: Set<string>): Promise<void> {
  let names: string[];
  try {
    names = await readdir(filesDir);
  } catch (error) {
    if (isNotFound(error)) return;
    throw error;
  }
  await Promise.all(
    names
      .filter((name) => !currentFilenames.has(name))
      .map((name) => rm(join(filesDir, name), { recursive: true, force: true })),
  );
}

function isNotFound(error: unknown): boolean {
  return (
    typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT"
  );
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
