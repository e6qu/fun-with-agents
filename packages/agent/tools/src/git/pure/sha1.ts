// SHA-1, because git names objects and seals packs with it. It is used here to
// interoperate, and for nothing else: SHA-1 collisions can be made, so an
// object id says which object a remote named, not that nobody could have
// prepared two contents with that name. Streaming, so a file is hashed in the
// pieces it is read in.

import { toHex } from '@fwa/core';

export interface Sha1 {
  readonly update: (bytes: Uint8Array) => void;
  /** The 20-byte digest. The hasher must not be used after this. */
  readonly digest: () => Uint8Array;
}

export function sha1(): Sha1 {
  const h = new Uint32Array([0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0]);
  const block = new Uint8Array(64);
  const w = new Uint32Array(80);
  let filled = 0;
  let length = 0;

  const compress = (data: Uint8Array, at: number): void => {
    for (let i = 0; i < 16; i++) {
      const j = at + i * 4;
      w[i] = (((data[j] ?? 0) << 24) | ((data[j + 1] ?? 0) << 16) | ((data[j + 2] ?? 0) << 8) | (data[j + 3] ?? 0)) >>> 0;
    }
    for (let i = 16; i < 80; i++) {
      const x = (w[i - 3] ?? 0) ^ (w[i - 8] ?? 0) ^ (w[i - 14] ?? 0) ^ (w[i - 16] ?? 0);
      w[i] = ((x << 1) | (x >>> 31)) >>> 0;
    }
    let a = h[0] ?? 0;
    let b = h[1] ?? 0;
    let c = h[2] ?? 0;
    let d = h[3] ?? 0;
    let e = h[4] ?? 0;
    for (let i = 0; i < 80; i++) {
      let f: number;
      let k: number;
      if (i < 20) {
        f = (b & c) | (~b & d);
        k = 0x5a827999;
      } else if (i < 40) {
        f = b ^ c ^ d;
        k = 0x6ed9eba1;
      } else if (i < 60) {
        f = (b & c) | (b & d) | (c & d);
        k = 0x8f1bbcdc;
      } else {
        f = b ^ c ^ d;
        k = 0xca62c1d6;
      }
      const t = ((((a << 5) | (a >>> 27)) >>> 0) + (f >>> 0) + e + k + (w[i] ?? 0)) >>> 0;
      e = d;
      d = c;
      c = ((b << 30) | (b >>> 2)) >>> 0;
      b = a;
      a = t;
    }
    h[0] = ((h[0] ?? 0) + a) >>> 0;
    h[1] = ((h[1] ?? 0) + b) >>> 0;
    h[2] = ((h[2] ?? 0) + c) >>> 0;
    h[3] = ((h[3] ?? 0) + d) >>> 0;
    h[4] = ((h[4] ?? 0) + e) >>> 0;
  };

  const update = (bytes: Uint8Array): void => {
    length += bytes.length;
    let at = 0;
    if (filled > 0) {
      const take = Math.min(64 - filled, bytes.length);
      block.set(bytes.subarray(0, take), filled);
      filled += take;
      at = take;
      if (filled < 64) return;
      compress(block, 0);
      filled = 0;
    }
    while (at + 64 <= bytes.length) {
      compress(bytes, at);
      at += 64;
    }
    if (at < bytes.length) {
      block.set(bytes.subarray(at), 0);
      filled = bytes.length - at;
    }
  };

  const digest = (): Uint8Array => {
    const bits = length * 8;
    const tail = new Uint8Array(filled < 56 ? 64 : 128);
    tail.set(block.subarray(0, filled), 0);
    tail[filled] = 0x80;
    const n = tail.length;
    const high = Math.floor(bits / 0x100000000);
    const low = bits >>> 0;
    tail[n - 8] = (high >>> 24) & 255;
    tail[n - 7] = (high >>> 16) & 255;
    tail[n - 6] = (high >>> 8) & 255;
    tail[n - 5] = high & 255;
    tail[n - 4] = (low >>> 24) & 255;
    tail[n - 3] = (low >>> 16) & 255;
    tail[n - 2] = (low >>> 8) & 255;
    tail[n - 1] = low & 255;
    for (let at = 0; at < n; at += 64) compress(tail, at);
    const out = new Uint8Array(20);
    for (let i = 0; i < 5; i++) {
      const v = h[i] ?? 0;
      out[i * 4] = v >>> 24;
      out[i * 4 + 1] = (v >>> 16) & 255;
      out[i * 4 + 2] = (v >>> 8) & 255;
      out[i * 4 + 3] = v & 255;
    }
    return out;
  };

  return { update, digest };
}

export function sha1Hex(bytes: Uint8Array): string {
  const hasher = sha1();
  hasher.update(bytes);
  return toHex(hasher.digest());
}
