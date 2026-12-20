export type ForcedAction = "deploy" | "redeploy";

export interface ParsedCommand {
  action: ForcedAction;
  message: string;
}

export interface CommandError {
  error: string;
}

export interface OutputSink {
  write(text: string): unknown;
}

export interface ApplyOptions {
  env?: NodeJS.ProcessEnv;
  stdout?: OutputSink;
  stderr?: OutputSink;
  stdin?: AsyncIterable<Uint8Array | string>;
  fetchImpl?: typeof fetch;
  tokenPath?: string;
  baseUrl?: string;
  command?: string;
  body?: Uint8Array;
}

export function parseForcedCommand(raw: string | undefined): ParsedCommand | CommandError;
export function main(options?: ApplyOptions): Promise<number>;
