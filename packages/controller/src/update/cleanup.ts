import type Docker from "dockerode";

export interface ContainerRemovalResult {
  removed: boolean;
  alreadyAbsent: boolean;
  ignoredConflict: boolean;
  error: string | null;
}

/**
 * Remove an ephemeral container by immutable ID (or a unique name when an ID
 * is unavailable). Optionally ignore 409 conflicts, which Docker returns when
 * AutoRemove or another concurrent cleanup has already started removing it.
 */
export async function removeContainerIfPresent(
  docker: Docker,
  containerRef: string,
  options: { ignoreConflict?: boolean } = {},
): Promise<ContainerRemovalResult> {
  try {
    await docker.getContainer(containerRef).remove({ force: true });
    return { removed: true, alreadyAbsent: false, ignoredConflict: false, error: null };
  } catch (error) {
    if (isDockerStatus(error, 404) || isDockerNotFound(error)) {
      return { removed: false, alreadyAbsent: true, ignoredConflict: false, error: null };
    }
    if (options.ignoreConflict === true && isDockerStatus(error, 409)) {
      return { removed: false, alreadyAbsent: false, ignoredConflict: true, error: null };
    }
    return {
      removed: false,
      alreadyAbsent: false,
      ignoredConflict: false,
      error: errorMessage(error),
    };
  }
}

export function isDockerStatus(error: unknown, status: number): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { statusCode?: unknown }).statusCode === status
  );
}

export function isDockerNotFound(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  if (isDockerStatus(error, 404)) return true;
  const dockerError = error as {
    json?: { message?: unknown };
    reason?: unknown;
    message?: unknown;
  };
  const text =
    typeof dockerError.json?.message === "string"
      ? dockerError.json.message
      : typeof dockerError.reason === "string"
        ? dockerError.reason
        : typeof dockerError.message === "string"
          ? dockerError.message
          : "";
  return /\bnot found\b|\bno such container\b/i.test(text);
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  if (typeof error === "object" && error !== null) {
    const record = error as {
      json?: { message?: unknown };
      reason?: unknown;
      message?: unknown;
    };
    if (typeof record.json?.message === "string") return record.json.message;
    if (typeof record.reason === "string") return record.reason;
    if (typeof record.message === "string") return record.message;
  }
  return String(error);
}
