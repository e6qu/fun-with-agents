// The bytes a connection has read and not yet framed. A frame may arrive in as
// many pieces as the client likes; joining each piece to all those before it
// would copy a frame once per piece, so the space grows by doubling and what has
// been read is dropped by moving a start index.

export class ByteInbox {
  private bytes = new Uint8Array(4096);
  private start = 0;
  private end = 0;

  /** Adds `chunk` and returns every unread byte, as a view that is valid until the next call. */
  append(chunk: Uint8Array): Uint8Array {
    const unread = this.end - this.start;
    if (this.end + chunk.length > this.bytes.length) {
      if (unread + chunk.length <= this.bytes.length / 2) {
        this.bytes.copyWithin(0, this.start, this.end);
      } else {
        let size = this.bytes.length;
        while (size < (unread + chunk.length) * 2) size *= 2;
        const grown = new Uint8Array(size);
        grown.set(this.bytes.subarray(this.start, this.end));
        this.bytes = grown;
      }
      this.start = 0;
      this.end = unread;
    }
    this.bytes.set(chunk, this.end);
    this.end += chunk.length;
    return this.bytes.subarray(this.start, this.end);
  }

  /** Drops the first `count` unread bytes. Once nothing is unread, a large space is let go. */
  consume(count: number): void {
    this.start += count;
    if (this.start === this.end) {
      this.start = 0;
      this.end = 0;
      if (this.bytes.length > 65_536) this.bytes = new Uint8Array(4096);
    }
  }
}
