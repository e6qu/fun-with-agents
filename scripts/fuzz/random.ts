// A seeded source of choices for the fuzzers. Each input is made from a
// generator seeded with the run's seed and the input's number, so any input of
// a run can be made again from those two numbers alone: a run that hangs or
// runs out of memory is reported by the number of the input it was on.
//
// sfc32, seeded through splitmix32: small, fast, and good enough to choose
// with. Not for anything secret.

function splitmix32(state: number): () => number {
  let s = state >>> 0;
  return () => {
    s = (s + 0x9e3779b9) >>> 0;
    let z = s;
    z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0;
    z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0;
    return (z ^ (z >>> 16)) >>> 0;
  };
}

export class Random {
  #a: number;
  #b: number;
  #c: number;
  #d: number;

  private constructor(a: number, b: number, c: number, d: number) {
    this.#a = a;
    this.#b = b;
    this.#c = c;
    this.#d = d;
    for (let i = 0; i < 12; i++) this.next();
  }

  /** The generator for input number `iteration` of the run seeded `seed`. */
  static of(seed: number, iteration: number): Random {
    const mix = splitmix32((seed ^ Math.imul(iteration, 0x27d4eb2d)) >>> 0);
    mix();
    const fold = splitmix32((mix() ^ iteration ^ Math.floor(iteration / 0x100000000)) >>> 0);
    return new Random(fold(), fold(), fold(), fold());
  }

  /** A 32-bit unsigned integer. */
  next(): number {
    const t = (((this.#a + this.#b) >>> 0) + this.#d) >>> 0;
    this.#d = (this.#d + 1) >>> 0;
    this.#a = this.#b ^ (this.#b >>> 9);
    this.#b = (this.#c + (this.#c << 3)) >>> 0;
    this.#c = ((this.#c << 21) | (this.#c >>> 11)) >>> 0;
    this.#c = (this.#c + t) >>> 0;
    return t;
  }

  /** An integer in [0, n). */
  below(n: number): number {
    if (n <= 0) return 0;
    if (n <= 0x100000000) return Math.floor((this.next() / 0x100000000) * n);
    return Math.floor((this.next() * 0x100000000 + this.next()) / 2 ** 64 * n);
  }

  /** An integer in [low, high]. */
  between(low: number, high: number): number {
    return low + this.below(high - low + 1);
  }

  chance(p: number): boolean {
    return this.next() / 0x100000000 < p;
  }

  pick<T>(items: readonly T[]): T {
    const item = items[this.below(items.length)];
    if (item === undefined) throw new Error('pick from an empty list');
    return item;
  }

  /** Chooses by weight: `[[3, a], [1, b]]` gives `a` three times as often as `b`. */
  weighted<T>(choices: readonly (readonly [number, T])[]): T {
    let total = 0;
    for (const [weight] of choices) total += weight;
    let at = this.below(total);
    for (const [weight, value] of choices) {
      if (at < weight) return value;
      at -= weight;
    }
    throw new Error('weighted: no choice');
  }

  /**
   * A size that is usually small and sometimes large: most inputs exercise the
   * grammar, and a few the parser's cost on long or repeated structure.
   */
  size(small: number, large: number): number {
    return this.weighted<() => number>([
      [80, () => this.below(small + 1)],
      [15, () => this.below(Math.min(large, small * 16) + 1)],
      [5, () => this.below(large + 1)],
    ])();
  }

  bytes(length: number): Uint8Array {
    const out = new Uint8Array(length);
    for (let i = 0; i < length; i++) out[i] = this.next() & 0xff;
    return out;
  }
}
