// git's readers of what a remote sends: packs (zlib streams, whole objects and
// both kinds of delta), trees, commits and pkt-lines. Packs are made valid and
// then mutated, and some are sealed again with a correct checksum, so that a
// mutation reaches past the checksum into the objects.

import { createHash } from 'node:crypto';
import { deflateSync, inflateSync } from 'node:zlib';
import { applyDelta, encodeTree, indexPack, inflateZlib, objectId, parsePkts, parseTree, pktData, treeOfCommit, zlibStored } from '../../../packages/agent/git/src/index.ts';
import type { ObjectId, ObjectType, PackFailure, PackLimits, TreeEntry } from '../../../packages/agent/git/src/index.ts';
import { bytesInput, holds, same } from '../harness.ts';
import type { Target } from '../harness.ts';
import { concatBytes, mutateBytes } from '../mutate.ts';
import type { Random } from '../random.ts';

const LIMITS: PackLimits = { maxObjectBytes: 1 << 22, maxUnpackedBytes: 1 << 24, maxDeltaDepth: 50 };
const encoder = new TextEncoder();

function sha1(bytes: Uint8Array): Uint8Array {
  return new Uint8Array(createHash('sha1').update(bytes).digest());
}

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('hex');
}

/** Content that compresses in different ways: text, runs, random bytes. */
function content(random: Random): Uint8Array {
  return random.weighted<() => Uint8Array>([
    [3, () => encoder.encode(Array.from({ length: random.size(4, 400) }, () => random.pick(['line ', 'of ', 'text\n', 'a', 'b', '{', '}', '\t'])).join(''))],
    [1, () => new Uint8Array(random.size(16, 70_000)).fill(random.below(256))],
    [2, () => random.bytes(random.size(16, 3000))],
    [1, () => new Uint8Array(0)],
  ])();
}

function deflate(random: Random, data: Uint8Array): Uint8Array {
  return random.weighted<() => Uint8Array>([
    [4, () => new Uint8Array(deflateSync(data, { level: random.between(0, 9), strategy: random.below(5), memLevel: random.between(1, 9), windowBits: random.between(9, 15) }))],
    [1, () => concatBytes(zlibStored(data))],
  ])();
}

// --- deltas -----------------------------------------------------------------------

function sizeHeader(value: number): number[] {
  const out: number[] = [];
  let rest = value;
  do {
    let byte = rest & 0x7f;
    rest = Math.floor(rest / 128);
    if (rest > 0) byte |= 0x80;
    out.push(byte);
  } while (rest > 0);
  return out;
}

/** A delta from `base`, of copies from it and inserts, and the result it makes. */
function makeDelta(random: Random, base: Uint8Array): { readonly delta: Uint8Array; readonly result: Uint8Array } {
  const instructions: number[] = [];
  const result: number[] = [];
  for (let i = random.size(3, 40); i > 0; i--) {
    if (base.length > 0 && random.chance(0.6)) {
      const from = random.below(base.length);
      const length = random.between(1, Math.min(base.length - from, random.chance(0.1) ? 0x10000 : 300));
      const encodedLength = length === 0x10000 ? 0 : length;
      let op = 0x80;
      const args: number[] = [];
      for (let b = 0; b < 4; b++) {
        const byte = Math.floor(from / 2 ** (8 * b)) & 255;
        if (byte !== 0 || random.chance(0.1)) {
          op |= 1 << b;
          args.push(byte);
        }
      }
      for (let b = 0; b < 3; b++) {
        const byte = Math.floor(encodedLength / 2 ** (8 * b)) & 255;
        if (byte !== 0 || random.chance(0.1)) {
          op |= 0x10 << b;
          args.push(byte);
        }
      }
      instructions.push(op, ...args);
      for (let k = from; k < from + length; k++) result.push(base[k] ?? 0);
    } else {
      const insert = random.bytes(random.between(1, 127));
      instructions.push(insert.length, ...insert);
      result.push(...insert);
    }
  }
  return { delta: Uint8Array.from([...sizeHeader(base.length), ...sizeHeader(result.length), ...instructions]), result: Uint8Array.from(result) };
}

/** git's delta format, written again from its description, to check `applyDelta` against. */
function referenceDelta(base: Uint8Array, delta: Uint8Array): Uint8Array | undefined {
  let at = 0;
  const varint = (): number | undefined => {
    let value = 0;
    let scale = 1;
    for (;;) {
      const byte = delta[at++];
      if (byte === undefined) return undefined;
      value += (byte & 0x7f) * scale;
      scale *= 128;
      if (value > Number.MAX_SAFE_INTEGER) return undefined;
      if (byte < 0x80) return value;
    }
  };
  const baseSize = varint();
  const resultSize = varint();
  if (baseSize === undefined || resultSize === undefined || baseSize !== base.length || resultSize > LIMITS.maxObjectBytes) return undefined;
  const out: number[] = [];
  while (at < delta.length) {
    const op = delta[at++] ?? 0;
    if (op === 0) return undefined;
    if (op < 0x80) {
      if (at + op > delta.length) return undefined;
      for (let k = 0; k < op; k++) out.push(delta[at + k] ?? 0);
      at += op;
      continue;
    }
    let from = 0;
    let length = 0;
    for (let b = 0; b < 7; b++) {
      if ((op & (1 << b)) === 0) continue;
      const byte = delta[at++];
      if (byte === undefined) return undefined;
      if (b < 4) from += byte * 2 ** (8 * b);
      else length += byte * 2 ** (8 * (b - 4));
    }
    if (length === 0) length = 0x10000;
    if (from + length > base.length) return undefined;
    for (let k = from; k < from + length; k++) out.push(base[k] ?? 0);
    if (out.length > resultSize) return undefined;
  }
  return out.length === resultSize ? Uint8Array.from(out) : undefined;
}

function framed(parts: readonly Uint8Array[]): Uint8Array {
  const out: Uint8Array[] = [];
  for (const part of parts) out.push(Uint8Array.of((part.length >>> 24) & 255, (part.length >>> 16) & 255, (part.length >>> 8) & 255, part.length & 255), part);
  return concatBytes(out);
}

function unframed(input: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  let at = 0;
  while (at + 4 <= input.length) {
    const length = (((input[at] ?? 0) << 24) | ((input[at + 1] ?? 0) << 16) | ((input[at + 2] ?? 0) << 8) | (input[at + 3] ?? 0)) >>> 0;
    out.push(input.subarray(at + 4, Math.min(input.length, at + 4 + length)));
    at += 4 + length;
  }
  return out;
}

/** `applyDelta` agrees with the reference on every delta: the same result, or both refuse. */
const delta: Target = {
  name: 'git.delta',
  about: "git's delta format",
  generate: (random) => {
    const base = content(random);
    const made = makeDelta(random, base);
    const bytes = random.chance(0.3) ? made.delta : mutateBytes(random, made.delta);
    return framed([random.chance(0.05) ? mutateBytes(random, base) : base, bytes]);
  },
  check: (input) => {
    const [base = new Uint8Array(0), bytes = new Uint8Array(0)] = unframed(bytesInput(input));
    const admit = (size: number): PackFailure | undefined => (size > LIMITS.maxObjectBytes ? { kind: 'ObjectTooLarge', size, limit: LIMITS.maxObjectBytes } : undefined);
    const ours = applyDelta(base, bytes, admit);
    const reference = referenceDelta(base, bytes);
    holds(ours.ok === (reference !== undefined), () => `applyDelta ${ours.ok ? 'took' : `refused (${JSON.stringify(ours.ok ? '' : ours.error)})`} a delta the reference ${reference === undefined ? 'refused' : 'took'}`);
    if (ours.ok && reference !== undefined) holds(same(ours.value, reference), () => 'applyDelta and the reference made different results');
  },
};

// --- zlib -----------------------------------------------------------------------------

/** `inflateZlib` agrees with node's zlib: what one inflates, so does the other, to the same bytes. */
const zlib: Target = {
  name: 'git.zlib',
  about: "zlib streams, checked against node's zlib",
  generate: (random) => {
    const data = content(random);
    const stream = deflate(random, data);
    const mutated = random.weighted<() => Uint8Array>([
      [2, () => stream],
      [5, () => mutateBytes(random, stream)],
      [1, () => concatBytes([stream, random.bytes(random.size(2, 30))])],
      [1, () => random.bytes(random.size(10, 300))],
    ])();
    const limit = random.chance(0.8) ? data.length : random.below(data.length + 10);
    return concatBytes([Uint8Array.of((limit >>> 24) & 255, (limit >>> 16) & 255, (limit >>> 8) & 255, limit & 255), mutated]);
  },
  check: (input) => {
    const bytes = bytesInput(input);
    if (bytes.length < 4) return;
    const limit = (((bytes[0] ?? 0) << 24) | ((bytes[1] ?? 0) << 16) | ((bytes[2] ?? 0) << 8) | (bytes[3] ?? 0)) >>> 0;
    const stream = bytes.subarray(4);
    const pieces: Uint8Array[] = [];
    const ours = inflateZlib(stream, 0, limit, (piece) => pieces.push(piece.slice()));
    let theirs: Uint8Array | undefined;
    try {
      theirs = new Uint8Array(inflateSync(ours.ok ? stream.subarray(0, ours.value.next) : stream));
    } catch {
      theirs = undefined;
    }
    if (ours.ok) {
      const out = concatBytes(pieces);
      holds(out.length === ours.value.size && out.length <= limit, () => 'the size reported or the limit does not hold');
      holds(theirs !== undefined && same(out, theirs), () => `inflateZlib inflated a stream node's zlib refuses or reads otherwise: ${hex(stream.subarray(0, 64))}`);
    } else if (theirs !== undefined && ours.error.kind !== 'TooLong') {
      holds(theirs.length > limit, () => `inflateZlib refused (${JSON.stringify(ours.error)}) a stream node's zlib inflates: ${hex(stream.subarray(0, 64))}`);
    }
  },
};

// --- packs ------------------------------------------------------------------------------

const TYPE_CODE: { readonly [T in ObjectType]: number } = { commit: 1, tree: 2, blob: 3, tag: 4 };

function objectHeader(code: number, size: number): number[] {
  const out: number[] = [];
  let rest = Math.floor(size / 16);
  let first = (code << 4) | (size & 15);
  while (rest > 0) {
    out.push(first | 0x80);
    first = rest & 0x7f;
    rest = Math.floor(rest / 128);
  }
  out.push(first);
  return out;
}

function offsetBytes(back: number): number[] {
  const out = [back & 0x7f];
  let rest = Math.floor(back / 128);
  while (rest > 0) {
    rest -= 1;
    out.unshift(0x80 | (rest & 0x7f));
    rest = Math.floor(rest / 128);
  }
  return out;
}

function seal(body: Uint8Array): Uint8Array {
  return concatBytes([body, sha1(body)]);
}

function treeBytes(random: Random): Uint8Array {
  const entries: TreeEntry[] = [];
  const names = new Set<string>();
  for (let i = random.size(2, 30); i > 0; i--) {
    const name = random.pick(['a', 'b.txt', 'src', 'README', 'x'.repeat(random.between(1, 40)), 'é', String(random.below(1000))]);
    if (names.has(name)) continue;
    names.add(name);
    entries.push({ name, kind: random.pick(['Regular', 'Executable', 'Link', 'Submodule', 'Directory'] as const), id: hex(random.bytes(20)) as ObjectId });
  }
  return encodeTree(entries);
}

function commitBytes(random: Random): Uint8Array {
  return encoder.encode(`tree ${hex(random.bytes(20))}\nauthor A <a@b> 1 +0000\ncommitter A <a@b> 1 +0000\n\n${'message\n'.repeat(random.size(1, 20))}`);
}

/** A valid pack of whole objects and deltas of both kinds, some in chains. */
function makePack(random: Random): Uint8Array {
  const objects: { readonly type: ObjectType; readonly content: Uint8Array; readonly offset: number; readonly id: Uint8Array }[] = [];
  const parts: Uint8Array[] = [];
  let offset = 12;
  const total = random.size(4, 400);
  for (let i = 0; i < total; i++) {
    let part: Uint8Array;
    let made: (typeof objects)[number];
    const base = objects.length > 0 && random.chance(0.6) ? random.pick(random.chance(0.5) ? objects.slice(-3) : objects) : undefined;
    if (base === undefined) {
      const type = random.weighted<ObjectType>([[5, 'blob'], [2, 'tree'], [2, 'commit'], [1, 'tag']]);
      const bytes = type === 'tree' ? treeBytes(random) : type === 'commit' ? commitBytes(random) : content(random);
      part = concatBytes([Uint8Array.from(objectHeader(TYPE_CODE[type], bytes.length)), deflate(random, bytes)]);
      made = { type, content: bytes, offset, id: hexBytes(objectId(type, bytes)) };
    } else {
      const { delta: bytes, result } = makeDelta(random, base.content);
      const byReference = random.chance(0.4);
      const header = byReference ? [...objectHeader(7, bytes.length), ...base.id] : [...objectHeader(6, bytes.length), ...offsetBytes(offset - base.offset)];
      part = concatBytes([Uint8Array.from(header), deflate(random, bytes)]);
      made = { type: base.type, content: result, offset, id: hexBytes(objectId(base.type, result)) };
    }
    objects.push(made);
    parts.push(part);
    offset += part.length;
  }
  const head = Uint8Array.of(0x50, 0x41, 0x43, 0x4b, 0, 0, 0, 2, (total >>> 24) & 255, (total >>> 16) & 255, (total >>> 8) & 255, total & 255);
  return seal(concatBytes([head, ...parts]));
}

function hexBytes(id: string): Uint8Array {
  return new Uint8Array(Buffer.from(id, 'hex'));
}

/** Many deltas against one base: what a hostile remote sends to make the reader work hard. */
function wideDeltaPack(random: Random): Uint8Array {
  const base = encoder.encode('base\n');
  const count = random.size(1000, 200_000);
  const parts: Uint8Array[] = [concatBytes([Uint8Array.from(objectHeader(3, base.length)), concatBytes(zlibStored(base))])];
  const delta = Uint8Array.of(base.length, 1, 1, 0x41);
  const stream = concatBytes(zlibStored(delta));
  const byId = random.chance(0.5);
  const baseId = hexBytes(objectId('blob', base));
  let offset = 12 + (parts[0]?.length ?? 0);
  for (let i = 0; i < count; i++) {
    const header = byId ? [...objectHeader(7, delta.length), ...baseId] : [...objectHeader(6, delta.length), ...offsetBytes(offset - 12)];
    const part = concatBytes([Uint8Array.from(header), stream]);
    parts.push(part);
    offset += part.length;
  }
  const total = count + 1;
  const head = Uint8Array.of(0x50, 0x41, 0x43, 0x4b, 0, 0, 0, 2, (total >>> 24) & 255, (total >>> 16) & 255, (total >>> 8) & 255, total & 255);
  return seal(concatBytes([head, ...parts]));
}

/**
 * Any pack is indexed or refused with a `PackFailure`, in bounded time; every
 * object of a pack that is indexed can be read, and hashes to its id.
 */
const pack: Target = {
  name: 'git.pack',
  about: 'packs from a remote: whole objects, offset and reference deltas',
  generate: (random) => {
    const valid = random.chance(0.03) ? wideDeltaPack(random) : makePack(random);
    return random.weighted<() => Uint8Array>([
      [2, () => valid],
      [3, () => mutateBytes(random, valid)],
      [5, () => seal(mutateBytes(random, valid.subarray(0, valid.length - 20)))],
    ])();
  },
  check: (input) => {
    const bytes = bytesInput(input);
    const indexed = indexPack(bytes, LIMITS);
    if (!indexed.ok) return;
    const { objects, read } = indexed.value;
    const contents = new Map<ObjectId, Uint8Array[]>();
    const result = read(new Set(objects.keys()), (object, _offset, piece) => {
      const pieces = contents.get(object.id) ?? [];
      pieces.push(piece.slice());
      contents.set(object.id, pieces);
    });
    holds(result.ok, () => `an indexed pack does not read: ${JSON.stringify(result)}`);
    for (const [id, object] of objects) {
      const whole = concatBytes(contents.get(id) ?? []);
      holds(whole.length === object.size, () => `${id} read ${whole.length} bytes, not ${object.size}`);
      holds(objectId(object.type, whole) === id, () => `${id} does not hash to its id`);
    }
  },
};

// --- trees, commits and pkt-lines ------------------------------------------------------------

/** Any tree object reads to entries or a `TreeError`; entries read write back to a tree that reads the same. */
const tree: Target = {
  name: 'git.tree',
  about: 'tree objects',
  generate: (random) => {
    const bytes = treeBytes(random);
    return random.chance(0.2) ? bytes : mutateBytes(random, bytes);
  },
  check: (input) => {
    const read = parseTree(bytesInput(input));
    if (!read.ok) return;
    const again = parseTree(encodeTree(read.value));
    const byName = (entries: readonly TreeEntry[]): TreeEntry[] => [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    holds(again.ok && same(byName(again.value), byName(read.value)), () => 'a tree changed when written and read again');
  },
};

/** Any commit gives its tree or an error. */
const commit: Target = {
  name: 'git.commit',
  about: 'the tree line of commit objects',
  generate: (random) => {
    const bytes = commitBytes(random);
    return random.chance(0.2) ? bytes : mutateBytes(random, bytes);
  },
  check: (input) => {
    treeOfCommit(bytesInput(input));
  },
};

/** Any buffer splits into pkt-lines or an error; pkt-lines written read back the same. */
const pktLines: Target = {
  name: 'git.pkt-line',
  about: 'pkt-line framing',
  generate: (random) => {
    const parts: Uint8Array[] = [];
    for (let i = random.size(2, 40); i > 0; i--) {
      parts.push(random.weighted<() => Uint8Array>([
        [6, () => pktData(random.chance(0.5) ? encoder.encode(`want ${hex(random.bytes(20))}\n`) : random.bytes(random.size(10, 65516)))],
        [1, () => encoder.encode('0000')],
        [1, () => encoder.encode('0001')],
        [1, () => encoder.encode('0002')],
      ])());
    }
    const bytes = concatBytes(parts);
    return random.chance(0.3) ? bytes : mutateBytes(random, bytes);
  },
  check: (input) => {
    const read = parsePkts(bytesInput(input));
    if (!read.ok) return;
    const written = concatBytes(read.value.map((pkt) => (pkt.kind === 'Data' ? pktData(pkt.data) : encoder.encode(pkt.kind === 'Flush' ? '0000' : pkt.kind === 'Delimiter' ? '0001' : '0002'))));
    const again = parsePkts(written);
    holds(again.ok && same(again.value, read.value), () => 'pkt-lines changed when written and read again');
  },
};

export const gitTargets: readonly Target[] = [delta, zlib, pack, tree, commit, pktLines];
