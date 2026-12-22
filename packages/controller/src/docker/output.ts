/**
 * Docker multiplexes stdout and stderr into frames when a container has no TTY:
 * an 8-byte header (stream type, 3 zero bytes, big-endian size) then the payload.
 */
export class MultiplexedDecoder {
  readonly #onOutput: ((text: string) => void) | undefined;
  #pending: Buffer = Buffer.alloc(0);

  constructor(onOutput: ((text: string) => void) | undefined) {
    this.#onOutput = onOutput;
  }

  push(chunk: Buffer): void {
    this.#pending = this.#pending.length === 0 ? chunk : Buffer.concat([this.#pending, chunk]);

    for (;;) {
      if (this.#pending.length < 8) return;

      const type = this.#pending[0];
      if (type !== 0 && type !== 1 && type !== 2) {
        // Not a multiplexed frame: emit as-is rather than losing output.
        this.emit(this.#pending.toString("utf8"));
        this.#pending = Buffer.alloc(0);
        return;
      }

      const size = this.#pending.readUInt32BE(4);
      if (this.#pending.length < 8 + size) return;

      const payload = this.#pending.subarray(8, 8 + size);
      this.#pending = this.#pending.subarray(8 + size);
      this.emit(payload.toString("utf8"));
    }
  }

  private emit(text: string): void {
    if (text !== "") this.#onOutput?.(text);
  }
}
