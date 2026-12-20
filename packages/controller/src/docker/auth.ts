import { readFileSync } from "node:fs";
import type { RegistryCredentials } from "@dldc/deployer-api";
import type Docker from "dockerode";

export interface DockerAuthStore {
  /** Docker registry authconfig for an image reference, when configured. */
  authForImage(image: string): Docker.AuthConfig | undefined;
  /**
   * Register runtime credentials for a registry in memory. Runtime entries
   * override Docker config file entries with the same normalized key; the file
   * remains the fallback. Credentials are never persisted or logged.
   */
  authenticate(serverAddress: string, credentials: RegistryCredentials): void;
}

export interface DockerAuthEntry {
  /** Normalized registry key used for matching (host or host/path). */
  key: string;
  /** Original config key, sent to Docker as `serveraddress`. */
  serverAddress: string;
  auth: Docker.AuthConfigObject;
}

interface ImageLocation {
  host: string;
  repository: string;
}

const HUB_KEY = "docker.io";
const HUB_HOSTS = new Set([
  "docker.io",
  "index.docker.io",
  "registry-1.docker.io",
  "registry.hub.docker.com",
]);

/**
 * Resolve registry credentials from a Docker CLI `config.json` (`auths` map)
 * plus runtime credentials registered by deploy packages.
 *
 * The file is re-read on every lookup so `docker login` on the host is picked
 * up without restarting the controller. Runtime entries stay in memory, are
 * merged over file entries by normalized key, and then matched with the same
 * most-specific host/path rules. A missing or invalid file means no file
 * credentials, so public images keep working. Credentials are never logged.
 */
export function createDockerAuthStore(configPath: string): DockerAuthStore {
  const runtimeEntries = new Map<string, DockerAuthEntry>();

  return {
    authForImage(image) {
      const merged = new Map<string, DockerAuthEntry>();
      for (const entry of readAuthEntries(configPath)) {
        merged.set(entry.key, entry);
      }
      for (const [key, entry] of runtimeEntries) {
        merged.set(key, entry);
      }
      return findDockerAuth([...merged.values()], image);
    },
    authenticate(serverAddress, credentials) {
      const entry = runtimeAuthEntry(serverAddress, credentials);
      runtimeEntries.set(entry.key, entry);
    },
  };
}

export function parseDockerAuthConfig(raw: string): DockerAuthEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!isRecord(parsed) || !isRecord(parsed.auths)) {
    return [];
  }

  const byKey = new Map<string, DockerAuthEntry>();
  for (const [serverAddress, value] of Object.entries(parsed.auths)) {
    const auth = authConfigFromEntry(value, serverAddress);
    if (auth === undefined) continue;
    const key = normalizeRegistryKey(serverAddress);
    if (key === "") continue;
    byKey.set(key, { key, serverAddress: serverAddress.trim(), auth });
  }
  return [...byKey.values()];
}

export function findDockerAuth(
  entries: readonly DockerAuthEntry[],
  image: string,
): Docker.AuthConfig | undefined {
  const location = locateImage(image);
  if (location === undefined) return undefined;

  let best: DockerAuthEntry | undefined;
  for (const entry of entries) {
    if (!entryMatches(entry, location)) continue;
    if (best === undefined || entry.key.length > best.key.length) {
      best = entry;
    }
  }
  return best?.auth;
}

function runtimeAuthEntry(serverAddress: unknown, credentials: unknown): DockerAuthEntry {
  if (typeof serverAddress !== "string" || serverAddress.trim() === "") {
    throw new Error("registry server address must be a non-empty string");
  }
  const trimmedServerAddress = serverAddress.trim();
  const key = normalizeRegistryKey(trimmedServerAddress);
  if (key === "") {
    throw new Error("registry server address must be a non-empty string");
  }
  if (!isRecord(credentials)) {
    throw new Error("registry credentials must be an object");
  }

  const username = optionalRuntimeCredential(credentials.username, "username");
  const password = optionalRuntimeCredential(credentials.password, "password");
  const identityToken = optionalRuntimeCredential(credentials.identityToken, "identityToken");

  if ((username === undefined) !== (password === undefined)) {
    throw new Error("registry credentials must include both username and password");
  }
  if (username === undefined && identityToken === undefined) {
    throw new Error("registry credentials must include username/password or identityToken");
  }

  const auth: Docker.AuthConfigObject = { serveraddress: trimmedServerAddress };
  if (username !== undefined && password !== undefined) {
    auth.username = username;
    auth.password = password;
  }
  if (identityToken !== undefined) {
    auth.identitytoken = identityToken;
  }
  return { key, serverAddress: trimmedServerAddress, auth };
}

function optionalRuntimeCredential(
  value: unknown,
  field: "username" | "password" | "identityToken",
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value === "") {
    throw new Error(`registry credential ${field} must be a non-empty string`);
  }
  return value;
}

function readAuthEntries(configPath: string): DockerAuthEntry[] {
  let raw: string;
  try {
    raw = readFileSync(configPath, "utf8");
  } catch {
    return [];
  }
  return parseDockerAuthConfig(raw);
}

function authConfigFromEntry(
  value: unknown,
  serverAddress: string,
): Docker.AuthConfigObject | undefined {
  if (!isRecord(value)) return undefined;

  const decoded = decodeBasicAuth(typeof value.auth === "string" ? value.auth : "");
  const username = nonEmptyString(value.username) ?? decoded?.username;
  const password = typeof value.password === "string" ? value.password : decoded?.password;
  const identityToken = nonEmptyString(value.identitytoken) ?? nonEmptyString(value.identityToken);
  const registryToken = nonEmptyString(value.registrytoken) ?? nonEmptyString(value.registryToken);

  const hasBasic = username !== undefined && password !== undefined;
  if (!hasBasic && identityToken === undefined && registryToken === undefined) {
    return undefined;
  }

  const config: Docker.AuthConfigObject = { serveraddress: serverAddress };
  if (hasBasic) {
    config.username = username;
    config.password = password;
  }
  if (identityToken !== undefined) config.identitytoken = identityToken;
  if (registryToken !== undefined) config.registrytoken = registryToken;
  const email = nonEmptyString(value.email);
  if (email !== undefined) config.email = email;
  return config;
}

function decodeBasicAuth(raw: string): { username: string; password: string } | undefined {
  const value = raw.replace(/\s+/g, "");
  if (value === "") return undefined;

  const decoded = Buffer.from(value, "base64").toString("utf8");
  const colon = decoded.indexOf(":");
  if (colon === -1) return undefined;
  return { username: decoded.slice(0, colon), password: decoded.slice(colon + 1) };
}

function normalizeRegistryKey(raw: string): string {
  let value = raw.trim().toLowerCase();
  if (value === "") return "";
  value = value.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
  value = value.replace(/\/+$/, "");

  const slash = value.indexOf("/");
  const host = slash === -1 ? value : value.slice(0, slash);
  const rest = slash === -1 ? "" : value.slice(slash + 1);
  if (HUB_HOSTS.has(host) && (rest === "" || rest === "v1")) {
    return HUB_KEY;
  }
  return value;
}

function locateImage(image: string): ImageLocation | undefined {
  if (typeof image !== "string") return undefined;
  let name = image.trim();
  if (name === "") return undefined;

  const at = name.indexOf("@");
  if (at !== -1) name = name.slice(0, at);
  const lastSlash = name.lastIndexOf("/");
  const lastColon = name.lastIndexOf(":");
  if (lastColon > lastSlash) name = name.slice(0, lastColon);
  if (name === "") return undefined;

  const slash = name.indexOf("/");
  const first = slash === -1 ? name : name.slice(0, slash);
  const hasRegistry =
    slash !== -1 && (first === "localhost" || first.includes(".") || first.includes(":"));
  const host = canonicalRegistryHost(hasRegistry ? first : HUB_KEY);
  return { host, repository: name.toLowerCase() };
}

function entryMatches(entry: DockerAuthEntry, location: ImageLocation): boolean {
  if (entry.key === HUB_KEY) return location.host === HUB_KEY;

  const slash = entry.key.indexOf("/");
  if (slash === -1) return entry.key === location.host;

  const keyHost = entry.key.slice(0, slash);
  if (canonicalRegistryHost(keyHost) !== location.host) return false;
  return location.repository === entry.key || location.repository.startsWith(`${entry.key}/`);
}

function canonicalRegistryHost(host: string): string {
  const value = host.toLowerCase();
  return HUB_HOSTS.has(value) ? HUB_KEY : value;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
