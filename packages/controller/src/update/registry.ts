import type Docker from "dockerode";
import type { DockerAuthStore } from "../docker/auth.ts";
import { selectLatestReleaseVersion, TRUSTED_CONTROLLER_REPOSITORY } from "./version.ts";

const DEFAULT_CHECK_INTERVAL_MS = 300_000;
const DEFAULT_ERROR_CACHE_MS = 30_000;
const MAX_TAG_PAGES = 20;
const REQUEST_TIMEOUT_MS = 15_000;

export interface ReleaseCheckOutcome {
  /** Highest published exact semver release, if one is known. */
  latestVersion: string | null;
  /** Time of the last successful registry check, if any. */
  checkedAt: string | null;
  /** Error from the latest check attempt, if it failed. */
  error: string | null;
}

export interface ReleaseChecker {
  /**
   * Return the latest published release. Results (including recent failures)
   * are cached; pass `force` to bypass the cache for a final validation.
   */
  latestRelease(options?: { force?: boolean }): Promise<ReleaseCheckOutcome>;
}

export interface ReleaseCheckerOptions {
  dockerAuth?: DockerAuthStore;
  fetch?: typeof fetch;
  now?: () => number;
  /** Cache lifetime for successful registry checks. */
  intervalMs?: number;
  /** Cache lifetime for failed checks when no previous success exists. */
  errorCacheMs?: number;
}

interface CacheEntry {
  latestVersion: string | null;
  checkedAt: string;
  expiresAt: number;
}

interface RegistryLocation {
  apiBase: string;
  tokenUrl: string;
  repository: string;
}

const TRUSTED_LOCATION: RegistryLocation = {
  apiBase: "https://ghcr.io",
  tokenUrl: "https://ghcr.io/token?service=ghcr.io&scope=repository:etienne-dldc/deployer:pull",
  repository: "etienne-dldc/deployer",
};

/**
 * Checks GHCR for published controller release tags.
 *
 * The repository is fixed to the trusted official deployer repository; callers
 * only ever receive a validated semver version, never an arbitrary image ref.
 * Successful checks are cached to avoid GitHub Container Registry rate limits,
 * and failures are reported in the result instead of throwing so status reads
 * stay available while offline or unauthenticated.
 */
export function createReleaseChecker(options: ReleaseCheckerOptions = {}): ReleaseChecker {
  const fetchImpl = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const intervalMs = options.intervalMs ?? DEFAULT_CHECK_INTERVAL_MS;
  const errorCacheMs = options.errorCacheMs ?? Math.min(intervalMs, DEFAULT_ERROR_CACHE_MS);

  let successCache: CacheEntry | undefined;
  let failureCache: { error: string; expiresAt: number } | undefined;
  let inflight: Promise<ReleaseCheckOutcome> | undefined;

  async function check(): Promise<ReleaseCheckOutcome> {
    const startedAt = now();
    try {
      const latestVersion = await fetchLatestRelease(fetchImpl, options.dockerAuth);
      const checkedAt = new Date(now()).toISOString();
      successCache = {
        latestVersion,
        checkedAt,
        expiresAt: now() + intervalMs,
      };
      failureCache = undefined;
      return { latestVersion, checkedAt, error: null };
    } catch (error) {
      const message = errorMessage(error);
      if (successCache === undefined || now() >= successCache.expiresAt) {
        failureCache = { error: message, expiresAt: startedAt + errorCacheMs };
      } else {
        failureCache = {
          error: message,
          expiresAt: Math.min(startedAt + errorCacheMs, successCache.expiresAt),
        };
      }
      return {
        latestVersion: successCache?.latestVersion ?? null,
        checkedAt: successCache?.checkedAt ?? null,
        error: message,
      };
    }
  }

  return {
    async latestRelease({ force = false } = {}) {
      const currentTime = now();
      if (!force) {
        if (successCache !== undefined && currentTime < successCache.expiresAt) {
          return {
            latestVersion: successCache.latestVersion,
            checkedAt: successCache.checkedAt,
            error: null,
          };
        }
        if (failureCache !== undefined && currentTime < failureCache.expiresAt) {
          return {
            latestVersion: successCache?.latestVersion ?? null,
            checkedAt: successCache?.checkedAt ?? null,
            error: failureCache.error,
          };
        }
      }

      if (inflight !== undefined) return await inflight;
      const promise = check().finally(() => {
        if (inflight === promise) inflight = undefined;
      });
      inflight = promise;
      return await promise;
    },
  };
}

async function fetchLatestRelease(
  fetchImpl: typeof fetch,
  dockerAuth: DockerAuthStore | undefined,
): Promise<string | null> {
  const location = TRUSTED_LOCATION;
  const auth = dockerAuth?.authForImage(TRUSTED_CONTROLLER_REPOSITORY);
  const token = await fetchBearerToken(fetchImpl, location, auth);
  const tags = await fetchAllTags(fetchImpl, location, token);
  return selectLatestReleaseVersion(tags);
}

async function fetchBearerToken(
  fetchImpl: typeof fetch,
  location: RegistryLocation,
  auth: Docker.AuthConfig | undefined,
): Promise<string> {
  const headers: Record<string, string> = { Accept: "application/json" };
  const authorization = authorizationHeader(auth);
  if (authorization !== undefined) headers.Authorization = authorization;

  const response = await fetchWithTimeout(fetchImpl, location.tokenUrl, { headers });
  if (response.status === 401 || response.status === 403) {
    throw new Error(
      `GitHub Container Registry authentication failed (HTTP ${String(response.status)}); run "docker login ghcr.io" on the host`,
    );
  }
  if (!response.ok) {
    throw new Error(
      `GitHub Container Registry token request failed (HTTP ${String(response.status)})`,
    );
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new Error("GitHub Container Registry token response was not valid JSON");
  }
  if (!isRecord(payload)) {
    throw new Error("GitHub Container Registry token response was not an object");
  }
  const token =
    typeof payload.token === "string"
      ? payload.token
      : typeof payload.access_token === "string"
        ? payload.access_token
        : null;
  if (token === null || token === "") {
    throw new Error("GitHub Container Registry token response did not include a token");
  }
  return token;
}

async function fetchAllTags(
  fetchImpl: typeof fetch,
  location: RegistryLocation,
  token: string,
): Promise<string[]> {
  const tags: string[] = [];
  let nextUrl: string | undefined =
    `${location.apiBase}/v2/${location.repository}/tags/list?n=1000`;

  for (let page = 0; page < MAX_TAG_PAGES && nextUrl !== undefined; page += 1) {
    const response = await fetchWithTimeout(fetchImpl, nextUrl, {
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${token}`,
      },
    });
    if (response.status === 401 || response.status === 403) {
      throw new Error(
        `GitHub Container Registry authentication failed (HTTP ${String(response.status)}); run "docker login ghcr.io" on the host`,
      );
    }
    if (response.status === 404) {
      throw new Error(`GitHub Container Registry repository ${location.repository} was not found`);
    }
    if (!response.ok) {
      throw new Error(
        `GitHub Container Registry tag list failed (HTTP ${String(response.status)})`,
      );
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new Error("GitHub Container Registry tag list response was not valid JSON");
    }
    if (!isRecord(payload) || !Array.isArray(payload.tags)) {
      throw new Error("GitHub Container Registry tag list response did not include tags");
    }
    for (const tag of payload.tags) {
      if (typeof tag === "string") tags.push(tag);
    }

    nextUrl = nextPageUrl(response.headers.get("link"), location);
  }

  return tags;
}

function nextPageUrl(linkHeader: string | null, location: RegistryLocation): string | undefined {
  if (linkHeader === null) return undefined;
  for (const part of linkHeader.split(",")) {
    const match = /^\s*<([^>]+)>\s*;\s*rel="?next"?\s*$/i.exec(part);
    if (match === null) continue;
    let url: URL;
    try {
      url = new URL(match[1]!, location.apiBase);
    } catch {
      return undefined;
    }
    if (url.origin !== new URL(location.apiBase).origin) return undefined;
    if (!url.pathname.startsWith(`/v2/${location.repository}/tags/list`)) return undefined;
    return url.toString();
  }
  return undefined;
}

function authorizationHeader(auth: Docker.AuthConfig | undefined): string | undefined {
  if (auth === undefined) return undefined;
  const record: unknown = auth;
  if (!isRecord(record)) return undefined;
  if (typeof record.username === "string" && typeof record.password === "string") {
    const basic = Buffer.from(`${record.username}:${record.password}`).toString("base64");
    return `Basic ${basic}`;
  }
  if (typeof record.registrytoken === "string" && record.registrytoken !== "") {
    return `Bearer ${record.registrytoken}`;
  }
  if (typeof record.identitytoken === "string" && record.identitytoken !== "") {
    return `Bearer ${record.identitytoken}`;
  }
  return undefined;
}

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
): Promise<Response> {
  const signal =
    typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
      ? AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      : undefined;
  try {
    return await fetchImpl(url, { ...init, ...(signal === undefined ? {} : { signal }) });
  } catch (error) {
    throw new Error(`could not reach GitHub Container Registry: ${errorMessage(error)}`);
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
