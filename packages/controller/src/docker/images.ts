import type Docker from "dockerode";
import type { DockerAuthStore } from "./auth.ts";

export interface ImageManager {
  /** Pull the ref and return its immutable form (`repo@sha256:…`). */
  resolve(ref: string): Promise<string>;
}

export interface ImageManagerOptions {
  /** Registry credentials forwarded to Docker when pulling images. */
  dockerAuth?: DockerAuthStore;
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
