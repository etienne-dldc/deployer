/** Trusted repository whose published release tags may be installed. */
export const TRUSTED_CONTROLLER_REPOSITORY = "ghcr.io/etienne-dldc/deployer";

export interface Semver {
  major: number;
  minor: number;
  patch: number;
}

const RELEASE_TAG = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

/**
 * Parse a published release tag.
 *
 * Only exact `major.minor.patch` release tags are accepted. Branch tags
 * (`main`, `latest`) and moving major/minor tags (`0.8`) are deliberately
 * ignored: they are duplicates of a release or not immutable releases.
 */
export function parseReleaseTag(tag: string): Semver | null {
  if (typeof tag !== "string") return null;
  const match = RELEASE_TAG.exec(tag.trim());
  if (match === null) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  };
}

export function compareSemver(a: Semver, b: Semver): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
}

/** Pick the highest exact semver tag, returning its canonical version string. */
export function selectLatestReleaseVersion(tags: readonly string[]): string | null {
  let best: Semver | null = null;
  let bestVersion: string | null = null;
  for (const tag of tags) {
    const version = parseReleaseTag(tag);
    if (version === null) continue;
    if (best === null || compareSemver(version, best) > 0) {
      best = version;
      bestVersion = `${String(version.major)}.${String(version.minor)}.${String(version.patch)}`;
    }
  }
  return bestVersion;
}

/** True only when `candidate` is a valid release strictly newer than `current`. */
export function isNewerRelease(current: string, candidate: string): boolean {
  const currentVersion = parseReleaseTag(current);
  const candidateVersion = parseReleaseTag(candidate);
  if (currentVersion === null || candidateVersion === null) return false;
  return compareSemver(candidateVersion, currentVersion) > 0;
}

/** True when `version` is a valid release at least as new as `target`. */
export function isAtLeastRelease(version: string, target: string): boolean {
  const currentVersion = parseReleaseTag(version);
  const targetVersion = parseReleaseTag(target);
  if (currentVersion === null || targetVersion === null) return false;
  return compareSemver(currentVersion, targetVersion) >= 0;
}

/** Build the trusted image reference for a validated release version tag. */
export function controllerImageForVersion(version: string): string {
  if (parseReleaseTag(version) === null) {
    throw new Error(`invalid controller release version ${JSON.stringify(version)}`);
  }
  return `${TRUSTED_CONTROLLER_REPOSITORY}:${version}`;
}
