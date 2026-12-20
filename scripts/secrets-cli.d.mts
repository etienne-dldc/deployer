export interface OutputSink {
  write(text: string): unknown;
}

export interface SecretsCliOptions {
  env?: NodeJS.ProcessEnv;
  stdout?: OutputSink;
  stderr?: OutputSink;
  stdin?: AsyncIterable<Uint8Array | string>;
  fetchImpl?: typeof fetch;
  tokenPath?: string;
  baseUrl?: string;
  argv?: string[];
}

export function main(options?: SecretsCliOptions): Promise<number>;
