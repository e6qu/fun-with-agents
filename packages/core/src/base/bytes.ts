// Pure byte helpers. The core runs inside QuickJS as well (V11), which has no
// TextEncoder, so UTF-8 is implemented here rather than taken from a host.

export function utf8Encode(text: string): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < text.length; i++) {
    let code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const low = text.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00);
        i++;
      }
    }
    if (code >= 0xd800 && code <= 0xdfff) code = 0xfffd; // lone surrogate
    if (code < 0x80) {
      out.push(code);
    } else if (code < 0x800) {
      out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code < 0x10000) {
      out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      out.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }
  return Uint8Array.from(out);
}

export type Utf8Decoded =
  | { readonly kind: 'Text'; readonly text: string }
  | { readonly kind: 'NotUtf8'; readonly offset: number };

/** Strict decoder: malformed input is reported, never replaced. */
export function utf8Decode(bytes: Uint8Array): Utf8Decoded {
  const parts: string[] = [];
  let chunk: number[] = [];
  const flush = (): void => {
    if (chunk.length > 0) {
      parts.push(String.fromCharCode(...chunk));
      chunk = [];
    }
  };
  let i = 0;
  while (i < bytes.length) {
    const b0 = bytes[i] ?? 0;
    let code: number;
    let need: number;
    let min: number;
    if (b0 < 0x80) {
      code = b0;
      need = 0;
      min = 0;
    } else if (b0 >= 0xc2 && b0 <= 0xdf) {
      code = b0 & 0x1f;
      need = 1;
      min = 0x80;
    } else if (b0 >= 0xe0 && b0 <= 0xef) {
      code = b0 & 0x0f;
      need = 2;
      min = 0x800;
    } else if (b0 >= 0xf0 && b0 <= 0xf4) {
      code = b0 & 0x07;
      need = 3;
      min = 0x10000;
    } else {
      return { kind: 'NotUtf8', offset: i };
    }
    if (i + need > bytes.length - 1) return { kind: 'NotUtf8', offset: i };
    for (let k = 1; k <= need; k++) {
      const b = bytes[i + k] ?? 0;
      if ((b & 0xc0) !== 0x80) return { kind: 'NotUtf8', offset: i + k };
      code = (code << 6) | (b & 0x3f);
    }
    if (need > 0 && code < min) return { kind: 'NotUtf8', offset: i };
    if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return { kind: 'NotUtf8', offset: i };
    if (code >= 0x10000) {
      const c = code - 0x10000;
      chunk.push(0xd800 + (c >> 10), 0xdc00 + (c & 0x3ff));
    } else {
      chunk.push(code);
    }
    if (chunk.length >= 4096) flush();
    i += need + 1;
  }
  flush();
  return { kind: 'Text', text: parts.join('') };
}

const HEX = '0123456789abcdef';

export function toHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i] ?? 0;
    out += HEX.charAt(b >> 4) + HEX.charAt(b & 15);
  }
  return out;
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export function toBase64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i] ?? 0;
    const b1 = bytes[i + 1] ?? 0;
    const b2 = bytes[i + 2] ?? 0;
    const n = (b0 << 16) | (b1 << 8) | b2;
    out += B64.charAt((n >> 18) & 63) + B64.charAt((n >> 12) & 63);
    out += i + 1 < bytes.length ? B64.charAt((n >> 6) & 63) : '=';
    out += i + 2 < bytes.length ? B64.charAt(n & 63) : '=';
  }
  return out;
}

export type Base64Decoded =
  | { readonly kind: 'Bytes'; readonly bytes: Uint8Array }
  | { readonly kind: 'NotBase64'; readonly offset: number };

export function fromBase64(text: string): Base64Decoded {
  if (text.length % 4 !== 0) return { kind: 'NotBase64', offset: text.length };
  let pad = 0;
  if (text.endsWith('==')) pad = 2;
  else if (text.endsWith('=')) pad = 1;
  const size = (text.length / 4) * 3 - pad;
  const out = new Uint8Array(size < 0 ? 0 : size);
  let o = 0;
  for (let i = 0; i < text.length; i += 4) {
    let n = 0;
    for (let k = 0; k < 4; k++) {
      const ch = text.charAt(i + k);
      let v = B64.indexOf(ch);
      if (ch === '=' && i + k >= text.length - pad) v = 0;
      if (v < 0 || (ch === '=' && i + k < text.length - pad)) return { kind: 'NotBase64', offset: i + k };
      n = (n << 6) | v;
    }
    if (o < size) out[o++] = (n >> 16) & 255;
    if (o < size) out[o++] = (n >> 8) & 255;
    if (o < size) out[o++] = n & 255;
  }
  return { kind: 'Bytes', bytes: out };
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}
