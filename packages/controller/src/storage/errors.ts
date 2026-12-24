/** Raised when a storage usage/prune/volume request is invalid. */
export class StorageValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StorageValidationError";
  }
}

/** Raised when a requested Docker volume does not exist. */
export class VolumeNotFoundError extends Error {
  readonly volumeName: string;

  constructor(name: string) {
    super(`volume "${name}" not found`);
    this.name = "VolumeNotFoundError";
    this.volumeName = name;
  }
}

/** Raised when a Docker volume is still referenced by a container or service. */
export class VolumeInUseError extends Error {
  readonly volumeName: string;
  readonly usedBy: string[];

  constructor(name: string, usedBy: readonly string[] = []) {
    super(
      usedBy.length === 0
        ? `volume "${name}" is in use`
        : `volume "${name}" is in use by ${usedBy.join(", ")}`,
    );
    this.name = "VolumeInUseError";
    this.volumeName = name;
    this.usedBy = [...usedBy];
  }
}
