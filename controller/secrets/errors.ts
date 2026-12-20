/** A secret declaration, value or request body failed validation. */
export class SecretValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SecretValidationError";
  }
}

/** A secret group or variable is not part of the current declarations. */
export class SecretNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SecretNotFoundError";
  }
}
