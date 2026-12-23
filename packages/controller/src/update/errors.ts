/** Raised when self-update cannot run in the current environment. */
export class UpdateUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UpdateUnavailableError";
  }
}

/** Raised when an update cannot start because another operation is active. */
export class UpdateConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UpdateConflictError";
  }
}

/** Raised when the detached update helper could not be launched. */
export class UpdateLaunchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UpdateLaunchError";
  }
}
