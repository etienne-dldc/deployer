export type AdminTool = "secrets" | "state";

export const MAX_ADMIN_ENCODED_PAYLOAD_LENGTH = 4096;
export const MAX_ADMIN_ARGV_LENGTH = 64;
export const MAX_ADMIN_ARG_LENGTH = 2048;

export class AdminPayloadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AdminPayloadError";
  }
}

/**
 * Encode a restricted admin forced command for the container's deployer-admin
 * wrapper. The payload is base64url(JSON.stringify(argv)) without padding, so
 * arbitrary arguments (including spaces and punctuation) survive SSH without
 * shell interpolation.
 */
export function encodeAdminCommand(tool: AdminTool, argv: string[]): string {
  if (argv.length === 0) {
    throw new AdminPayloadError("admin command requires at least one argument");
  }
  if (argv.length > MAX_ADMIN_ARGV_LENGTH) {
    throw new AdminPayloadError("admin command has too many arguments");
  }
  for (const arg of argv) {
    if (typeof arg !== "string") {
      throw new AdminPayloadError("admin command arguments must be strings");
    }
    if (arg.includes("\u0000")) {
      throw new AdminPayloadError("admin command arguments cannot contain NUL");
    }
    if (arg.length > MAX_ADMIN_ARG_LENGTH) {
      throw new AdminPayloadError("admin command argument is too long");
    }
  }

  const payload = Buffer.from(JSON.stringify(argv), "utf8").toString("base64url");
  if (payload.length > MAX_ADMIN_ENCODED_PAYLOAD_LENGTH) {
    throw new AdminPayloadError("admin command payload is too large");
  }
  return `${tool} ${payload}`;
}
