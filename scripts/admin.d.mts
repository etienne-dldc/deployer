export type AdminTool = "secrets" | "state";

export interface ParsedAdminCommand {
  tool: AdminTool;
  argv: string[];
}

export interface AdminCommandError {
  error: string;
}

export interface OutputSink {
  write(text: string): unknown;
}

export interface AdminChild {
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "close", listener: (code: number | null) => void): unknown;
}

export type SpawnAdmin = (
  command: string,
  args: string[],
  options: { stdio: "inherit" },
) => AdminChild;

export interface AdminOptions {
  env?: NodeJS.ProcessEnv;
  stderr?: OutputSink;
  command?: string;
  secretsBin?: string;
  stateBin?: string;
  spawn?: SpawnAdmin;
}

export const MAX_ENCODED_PAYLOAD_LENGTH: number;
export const MAX_ARGV_LENGTH: number;
export const MAX_ARG_LENGTH: number;

export function parseAdminCommand(raw: string | undefined): ParsedAdminCommand | AdminCommandError;
export function main(options?: AdminOptions): Promise<number>;
