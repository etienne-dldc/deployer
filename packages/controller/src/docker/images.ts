import type Docker from "dockerode";
import type { DockerAuthStore } from "./auth.ts";

export interface ImageManager {
  /** Pull the ref and return its immutable form (`repo@sha256:…`). */
  resolve(ref: string): Promise<string>;
  /** Prune old unused images without ever throwing on individual failures. */
  pruneUnused(options?: PruneUnusedImagesOptions): Promise<PruneUnusedImagesResult>;
}

export interface ImageManagerOptions {
  /** Registry credentials forwarded to Docker when pulling images. */
  dockerAuth?: DockerAuthStore;
  /** Runner image that must always be protected from pruning. */
  runnerImage?: string;
  /** Managed controller container whose current image is protected. */
  controllerContainer?: string;
  /** Optional explicit controller image reference to protect. */
  controllerImage?: string;
}

export interface PruneUnusedImagesOptions {
  /** Images younger than this many days are skipped. Defaults to 7. */
  maxAgeDays?: number;
  /** Alias for maxAgeDays. */
  ageDays?: number;
  /** Reference time for age checks; defaults to now. */
  now?: Date | number | string;
  /** Additional image references that must be protected. */
  protectedImages?: readonly string[];
  runnerImage?: string;
  controllerContainer?: string;
  controllerImage?: string;
  /** Failure log sink; defaults to console.error. */
  log?: (message: string) => void;
}

export interface PruneUnusedImagesResult {
  scanned: number;
  removed: number;
  protected: number;
  skippedRecent: number;
  failed: number;
  errors: string[];
}

interface ParsedReference {
  repo: string;
  digest?: string;
}

type PullCallback = (error: unknown, stream: unknown) => void;

/**
 * Low-level image operations behind the internal API.
 *
 * Deploy runs have no network, so the controller pulls on their behalf and
 * returns the digest-pinned reference the service spec should store.
 */
export function createImageManager(
  docker: Docker,
  options: ImageManagerOptions = {},
): ImageManager {
  return {
    pruneUnused(pruneOptions = {}) {
      return pruneUnusedImages(docker, {
        ...(options.runnerImage === undefined ? {} : { runnerImage: options.runnerImage }),
        ...(options.controllerContainer === undefined
          ? {}
          : { controllerContainer: options.controllerContainer }),
        ...(options.controllerImage === undefined
          ? {}
          : { controllerImage: options.controllerImage }),
        ...pruneOptions,
      });
    },
    async resolve(ref) {
      const parsed = parseImageReference(ref);
      const auth = options.dockerAuth?.authForImage(ref);
      await pullImageWithAuth(docker, ref, auth);

      if (parsed.digest !== undefined) {
        return `${parsed.repo}@${parsed.digest}`;
      }

      const info = await inspectImage(docker, ref);
      const digest = selectRepoDigest(ref, parsed.repo, info.RepoDigests);
      return `${parsed.repo}@${digest}`;
    },
  };
}

/**
 * Remove old unused images while protecting anything referenced by a container
 * (including stopped ones), any current or previous Swarm service spec, the
 * runner image and the managed controller image. Individual removal failures
 * are collected and logged, never thrown.
 */
export async function pruneUnusedImages(
  docker: Docker,
  options: PruneUnusedImagesOptions = {},
): Promise<PruneUnusedImagesResult> {
  const result: PruneUnusedImagesResult = {
    scanned: 0,
    removed: 0,
    protected: 0,
    skippedRecent: 0,
    failed: 0,
    errors: [],
  };
  const log = options.log ?? ((message: string) => console.error(message));
  const maxAgeDays = options.maxAgeDays ?? options.ageDays ?? 7;
  if (!Number.isInteger(maxAgeDays) || maxAgeDays < 1) {
    throw new Error("prune maxAgeDays must be a positive integer");
  }
  const nowMs = resolvePruneNowMs(options.now);
  const cutoffMs = nowMs - maxAgeDays * 24 * 60 * 60 * 1000;

  const protectedRefs: string[] = [];
  const recordError = (message: string): void => {
    result.errors.push(message);
    log(message);
  };

  // Fail safe: without complete container/service protection data, remove nothing.
  let containers: Docker.ContainerInfo[];
  try {
    containers = await docker.listContainers({ all: true });
  } catch (error) {
    result.failed += 1;
    recordError(`prune images: cannot list containers: ${errorMessage(error)}`);
    return result;
  }
  for (const container of containers) {
    if (typeof container.ImageID === "string" && container.ImageID !== "") {
      protectedRefs.push(container.ImageID);
    }
    if (typeof container.Image === "string" && container.Image !== "") {
      protectedRefs.push(container.Image);
    }
  }

  let services: Docker.Service[];
  try {
    services = await docker.listServices();
  } catch (error) {
    result.failed += 1;
    recordError(`prune images: cannot list services: ${errorMessage(error)}`);
    return result;
  }
  for (const service of services) {
    for (const spec of [service.Spec, service.PreviousSpec]) {
      const taskTemplate = spec?.TaskTemplate;
      const containerSpec =
        taskTemplate && "ContainerSpec" in taskTemplate ? taskTemplate.ContainerSpec : undefined;
      const image = containerSpec?.Image;
      if (typeof image === "string" && image !== "") protectedRefs.push(image);
    }
  }

  if (options.runnerImage !== undefined && options.runnerImage !== "") {
    protectedRefs.push(options.runnerImage);
  }
  if (options.controllerImage !== undefined && options.controllerImage !== "") {
    protectedRefs.push(options.controllerImage);
  }
  if (options.protectedImages !== undefined) {
    protectedRefs.push(...options.protectedImages);
  }
  if (
    options.controllerContainer !== undefined &&
    options.controllerContainer !== "" &&
    typeof docker.getContainer === "function"
  ) {
    try {
      const info = await docker.getContainer(options.controllerContainer).inspect();
      if (typeof info.Config?.Image === "string" && info.Config.Image !== "") {
        protectedRefs.push(info.Config.Image);
      }
      if (typeof info.Image === "string" && info.Image !== "") {
        protectedRefs.push(info.Image);
      }
    } catch (error) {
      if (!isImageNotFound(error)) {
        recordError(
          `prune images: cannot inspect controller container ${JSON.stringify(options.controllerContainer)}: ${errorMessage(error)}`,
        );
      }
    }
  }

  let images: Docker.ImageInfo[];
  try {
    images = await docker.listImages();
  } catch (error) {
    result.failed += 1;
    recordError(`prune images: cannot list images: ${errorMessage(error)}`);
    return result;
  }
  result.scanned = images.length;

  const protectedAliases = expandImageReferences(protectedRefs);
  for (const image of images) {
    const aliases = imageAliases(image);
    if (isImageProtected(image, aliases, protectedAliases)) {
      result.protected += 1;
      continue;
    }

    const created = image.Created;
    if (typeof created !== "number" || !Number.isFinite(created)) {
      result.skippedRecent += 1;
      continue;
    }
    const createdMs = created > 1e12 ? created : created * 1000;
    if (createdMs > cutoffMs) {
      result.skippedRecent += 1;
      continue;
    }

    const attempt = await removeImageSafely(docker, image);
    for (const error of attempt.errors) {
      recordError(`prune images: ${error}`);
    }
    if (attempt.removed) {
      result.removed += 1;
    } else {
      result.failed += 1;
    }
  }

  return result;
}

async function removeImageSafely(
  docker: Docker,
  image: Docker.ImageInfo,
): Promise<{ removed: boolean; errors: string[] }> {
  const errors: string[] = [];
  let succeeded = false;
  let gone = false;
  const tags = (image.RepoTags ?? []).filter(
    (tag): tag is string => typeof tag === "string" && tag !== "" && tag !== "<none>:<none>",
  );

  // Prefer tag removals first: Docker refuses to remove a multi-tagged image by
  // ID without force, while removing tags one by one is safe and never forced.
  for (const tag of tags) {
    try {
      await docker.getImage(tag).remove({ force: false });
      succeeded = true;
    } catch (error) {
      if (isImageNotFound(error)) {
        succeeded = true;
        gone = true;
      } else {
        errors.push(`remove image ${tag}: ${errorMessage(error)}`);
      }
    }
  }

  if (!gone && typeof image.Id === "string" && image.Id !== "") {
    try {
      await docker.getImage(image.Id).remove({ force: false });
      succeeded = true;
    } catch (error) {
      if (isImageNotFound(error)) {
        succeeded = true;
      } else {
        errors.push(`remove image ${image.Id}: ${errorMessage(error)}`);
      }
    }
  }

  return { removed: succeeded, errors };
}

function imageAliases(image: Docker.ImageInfo): Set<string> {
  const aliases = new Set<string>();
  if (typeof image.Id === "string" && image.Id !== "") {
    aliases.add(image.Id);
    aliases.add(stripShaPrefix(image.Id));
  }
  for (const tag of image.RepoTags ?? []) {
    if (tag === "" || tag === "<none>:<none>") continue;
    for (const alias of expandImageReferences([tag])) aliases.add(alias);
  }
  for (const digest of image.RepoDigests ?? []) {
    for (const alias of expandImageReferences([digest])) aliases.add(alias);
  }
  return aliases;
}

function isImageProtected(
  image: Docker.ImageInfo,
  aliases: Set<string>,
  protectedAliases: Set<string>,
): boolean {
  for (const alias of aliases) {
    if (protectedAliases.has(alias)) return true;
  }
  if (typeof image.Id !== "string" || image.Id === "") return false;
  const imageId = stripShaPrefix(image.Id);
  for (const reference of protectedAliases) {
    const candidate = stripShaPrefix(reference);
    if (candidate.length < 12 || !/^[0-9a-f]+$/i.test(candidate)) continue;
    if (imageId.toLowerCase().startsWith(candidate.toLowerCase())) return true;
  }
  return false;
}

function expandImageReferences(refs: readonly string[]): Set<string> {
  const expanded = new Set<string>();
  for (const ref of refs) {
    if (typeof ref !== "string") continue;
    const raw = ref.trim();
    if (raw === "") continue;
    expanded.add(raw);
    expanded.add(stripShaPrefix(raw));
    const at = raw.indexOf("@");
    const name = at === -1 ? raw : raw.slice(0, at);
    const digest = at === -1 ? undefined : raw.slice(at + 1);
    const { repo, tag } = splitRepositoryTagWithDefault(name);
    if (digest !== undefined) {
      expanded.add(`${repo}@${digest}`);
      for (const repoAlias of dockerHubAliases(repo)) {
        expanded.add(`${repoAlias}@${digest}`);
      }
    } else {
      expanded.add(`${repo}:${tag}`);
      expanded.add(repo);
      for (const repoAlias of dockerHubAliases(repo)) {
        expanded.add(`${repoAlias}:${tag}`);
        expanded.add(repoAlias);
      }
    }
  }
  return expanded;
}

function splitRepositoryTagWithDefault(name: string): { repo: string; tag: string } {
  const lastSlash = name.lastIndexOf("/");
  const lastColon = name.lastIndexOf(":");
  if (lastColon > lastSlash) {
    const repo = name.slice(0, lastColon);
    const tag = name.slice(lastColon + 1);
    if (repo !== "" && tag !== "") return { repo, tag };
  }
  return { repo: name, tag: "latest" };
}

function stripShaPrefix(value: string): string {
  return value.startsWith("sha256:") ? value.slice("sha256:".length) : value;
}

function isImageNotFound(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const dockerError = error as { statusCode?: number; message?: string; reason?: string };
  if (dockerError.statusCode === 404) return true;
  return /\bnot found\b|\bno such image\b/i.test(dockerError.message ?? dockerError.reason ?? "");
}

function resolvePruneNowMs(now: Date | number | string | undefined): number {
  if (now === undefined) return Date.now();
  const value =
    now instanceof Date ? now.getTime() : typeof now === "number" ? now : Date.parse(now);
  if (!Number.isFinite(value)) {
    throw new Error("prune now must be a valid date");
  }
  return value;
}

/** Pull an image with the given Docker auth and wait for the pull stream to finish. */
export async function pullImageWithAuth(
  docker: Docker,
  ref: string,
  auth: Docker.AuthConfig | undefined,
): Promise<void> {
  const stream = await pullImage(docker, ref, auth);
  await consumePullStream(stream, ref);
}

function parseImageReference(ref: unknown): ParsedReference {
  if (typeof ref !== "string" || ref.trim() === "") {
    throw new Error("image reference must be a non-empty string");
  }
  if (/\s/.test(ref)) {
    throw new Error(`invalid image reference ${JSON.stringify(ref)}: whitespace is not allowed`);
  }

  const at = ref.indexOf("@");
  if (at !== -1) {
    const name = ref.slice(0, at);
    const digest = ref.slice(at + 1);
    if (name === "" || digest === "" || digest.includes("@")) {
      throw new Error(`invalid image reference ${JSON.stringify(ref)}`);
    }
    const { repo } = splitRepositoryTag(name);
    return { repo, digest };
  }

  return { repo: splitRepositoryTag(ref).repo };
}

/** Split a tag from a repository without confusing a registry port for a tag. */
function splitRepositoryTag(name: string): { repo: string; tag?: string } {
  const lastSlash = name.lastIndexOf("/");
  const lastColon = name.lastIndexOf(":");
  if (lastColon > lastSlash) {
    const repo = name.slice(0, lastColon);
    const tag = name.slice(lastColon + 1);
    if (repo === "" || tag === "") {
      throw new Error(`invalid image reference ${JSON.stringify(name)}`);
    }
    return { repo, tag };
  }
  return { repo: name };
}

function pullImage(
  docker: Docker,
  ref: string,
  auth: Docker.AuthConfig | undefined,
): Promise<NodeJS.ReadableStream> {
  return new Promise<NodeJS.ReadableStream>((resolve, reject) => {
    let settled = false;

    const fail = (error: unknown): void => {
      if (settled) return;
      settled = true;
      reject(new Error(`failed to pull image ${JSON.stringify(ref)}: ${errorMessage(error)}`));
    };
    const succeed = (stream: unknown): void => {
      if (settled) return;
      if (!isReadableStream(stream)) {
        fail("pull did not return a progress stream");
        return;
      }
      settled = true;
      resolve(stream);
    };
    const callback: PullCallback = (error, stream) => {
      if (error !== null && error !== undefined) fail(error);
      else succeed(stream);
    };

    try {
      const pull = docker.pull.bind(docker) as (...args: unknown[]) => unknown;
      let returned: unknown;
      if (docker.pull.length >= 4 && auth !== undefined) {
        returned = pull(ref, {}, callback, auth);
      } else if (docker.pull.length === 2) {
        returned = pull(ref, callback);
      } else if (docker.pull.length >= 3) {
        returned = pull(ref, {}, callback);
      } else {
        returned = pull(ref);
      }

      if (isPromiseLike(returned)) {
        void returned.then(succeed, fail);
      } else if (returned !== undefined) {
        succeed(returned);
      }
    } catch (error) {
      fail(error);
    }
  });
}

function consumePullStream(stream: NodeJS.ReadableStream, ref: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let buffer = "";

    const fail = (error: unknown): void => {
      if (settled) return;
      settled = true;
      reject(new Error(`failed to pull image ${JSON.stringify(ref)}: ${errorMessage(error)}`));
    };
    const succeed = (): void => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const processLine = (line: string): void => {
      if (settled) return;
      const trimmed = line.trim();
      if (trimmed === "") return;

      let event: unknown;
      try {
        event = JSON.parse(trimmed);
      } catch {
        return;
      }

      const message = pullErrorMessage(event);
      if (message !== null) fail(message);
    };
    const processChunk = (chunk: unknown): void => {
      if (settled) return;
      buffer += chunkText(chunk);
      let newline = buffer.indexOf("\n");
      while (newline !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        processLine(line);
        if (settled) return;
        newline = buffer.indexOf("\n");
      }
    };
    const finish = (): void => {
      if (settled) return;
      if (buffer.trim() !== "") processLine(buffer);
      buffer = "";
      if (!settled) succeed();
    };

    stream.on("data", processChunk);
    stream.once("error", fail);
    stream.once("end", finish);
    stream.once("close", finish);

    if ((stream as NodeJS.ReadableStream & { readableEnded?: boolean }).readableEnded === true) {
      finish();
    }
  });
}

function pullErrorMessage(event: unknown): string | null {
  if (typeof event !== "object" || event === null) return null;
  const record = event as Record<string, unknown>;
  const detail = record.errorDetail;
  if (typeof detail === "object" && detail !== null) {
    const message = (detail as Record<string, unknown>).message;
    if (typeof message === "string" && message !== "") return message;
  }
  if (typeof record.error === "string" && record.error !== "") return record.error;
  if (typeof record.error === "object" && record.error !== null) {
    const message = (record.error as Record<string, unknown>).message;
    if (typeof message === "string" && message !== "") return message;
  }
  return null;
}

async function inspectImage(docker: Docker, ref: string): Promise<{ RepoDigests?: unknown }> {
  try {
    return (await docker.getImage(ref).inspect()) as { RepoDigests?: unknown };
  } catch (error) {
    throw new Error(
      `failed to inspect image ${JSON.stringify(ref)} after pull: ${errorMessage(error)}`,
    );
  }
}

function selectRepoDigest(ref: string, repo: string, rawRepoDigests: unknown): string {
  const entries = Array.isArray(rawRepoDigests)
    ? rawRepoDigests.filter((entry): entry is string => typeof entry === "string")
    : [];
  const parsed = entries
    .map((entry) => {
      const at = entry.lastIndexOf("@");
      if (at <= 0 || at === entry.length - 1) return null;
      return { entry, repo: entry.slice(0, at), digest: entry.slice(at + 1) };
    })
    .filter((entry): entry is { entry: string; repo: string; digest: string } => entry !== null);

  const exact = parsed
    .filter((entry) => entry.repo === repo)
    .sort((a, b) => compareText(a.entry, b.entry));
  if (exact.length > 0) return exact[0]!.digest;

  const aliases = new Set(dockerHubAliases(repo));
  const matched = parsed
    .filter((entry) => aliases.has(entry.repo))
    .sort((a, b) => compareText(a.entry, b.entry));
  if (matched.length > 0) return matched[0]!.digest;

  throw new Error(
    `image ${JSON.stringify(ref)} has no repo digest after pull for repository ${JSON.stringify(repo)}`,
  );
}

function dockerHubAliases(repo: string): string[] {
  const aliases = new Set<string>();
  const prefixes = ["docker.io/", "index.docker.io/"];
  let rest = repo;
  for (const prefix of prefixes) {
    if (rest.startsWith(prefix)) {
      rest = rest.slice(prefix.length);
      break;
    }
  }

  if (rest !== repo) {
    aliases.add(rest);
    if (rest.startsWith("library/")) aliases.add(rest.slice("library/".length));
    return [...aliases];
  }

  const firstSegment = repo.includes("/") ? repo.slice(0, repo.indexOf("/")) : repo;
  const hasRegistry =
    firstSegment === "localhost" || firstSegment.includes(".") || firstSegment.includes(":");
  if (!hasRegistry) {
    aliases.add(`docker.io/${repo}`);
    aliases.add(`docker.io/library/${repo}`);
    aliases.add(`index.docker.io/${repo}`);
    aliases.add(`index.docker.io/library/${repo}`);
  }
  if (repo.startsWith("library/")) aliases.add(repo.slice("library/".length));
  return [...aliases];
}

function isReadableStream(value: unknown): value is NodeJS.ReadableStream {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { on?: unknown }).on === "function"
  );
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

function chunkText(chunk: unknown): string {
  if (typeof chunk === "string") return chunk;
  if (Buffer.isBuffer(chunk)) return chunk.toString("utf8");
  if (chunk instanceof Uint8Array) return Buffer.from(chunk).toString("utf8");
  return String(chunk);
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  if (typeof error === "object" && error !== null) {
    const record = error as { json?: { message?: unknown }; message?: unknown };
    if (typeof record.json?.message === "string") return record.json.message;
    if (typeof record.message === "string") return record.message;
  }
  return String(error);
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
