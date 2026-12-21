export interface OutputSink {
  write(text: string): unknown;
}

export interface StateCliOptions {
  env?: NodeJS.ProcessEnv;
  stdout?: OutputSink;
  stderr?: OutputSink;
  fetchImpl?: typeof fetch;
  tokenPath?: string;
  baseUrl?: string;
  argv?: string[];
}

export function main(options?: StateCliOptions): Promise<number>;
