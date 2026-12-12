// Reading and writing git packs. A pack that is read came from a remote and
// is hostile until shown otherwise: every size is checked against a limit
// before anything is inflated to it, every object's id is computed from its
// content, and the pack's own checksum is verified first.
//
// The reader never holds the pack's files in memory together. An object stored
// whole is inflated in pieces. An object stored as a delta needs its base in
// memory, so deltas are resolved from each base down, holding one chain at a
// time, and each object is rebuilt exactly once per pass. Commits and trees are
// kept, because the caller walks them.

import { bytesEqual, concatBytes, err, ok, utf8Encode } from '@fwa/core';
import type { Result } from '@fwa/core';
import { ObjectId, objectHasher, objectId } from '../objects/objects.ts';
import type { ObjectType } from '../objects/objects.ts';
import { sha1 } from '../objects/sha1.ts';
import { inflateZlib, zlibStored } from './zlib.ts';
import type { InflateError } from './zlib.ts';

export interface PackLimits {
  /** The most bytes one object may hold. */
  readonly maxObjectBytes: number;
  /** The most bytes all the pack's objects may hold together. */
  readonly maxUnpackedBytes: number;
  /** The longest chain of deltas between an object and one stored whole. */
  readonly maxDeltaDepth: number;
}

export type PackFailure =
  | { readonly kind: 'MalformedPack'; readonly detail: string }
  /** The pack's trailing SHA-1 is not the hash of what precedes it. */
  | { readonly kind: 'PackChecksumMismatch' }
  | { readonly kind: 'ObjectTooLarge'; readonly size: number; readonly limit: number }
  | { readonly kind: 'UnpackedTooLarge'; readonly limit: number }
  /** A delta copies from outside its base, or does not produce the size it declares. */
  | { readonly kind: 'DeltaInvalid'; readonly detail: string }
  | { readonly kind: 'DeltaTooDeep'; readonly limit: number }
  /** A delta whose base is not in the pack. */
  | { readonly kind: 'DeltaBaseMissing' };

export interface PackObject {
  readonly id: ObjectId;
  readonly type: ObjectType;
  readonly size: number;
}

type Stored = { readonly kind: 'Whole'; readonly type: ObjectType } | { readonly kind: 'OffsetDelta'; readonly base: number } | { readonly kind: 'ReferenceDelta'; readonly base: ObjectId };

interface Entry {
  readonly offset: number;
  readonly stored: Stored;
  /** The size of what the entry's zlib stream holds: the object, or the delta. */
  readonly streamSize: number;
  readonly streamAt: number;
  /** Set once the object is known: at once for one stored whole, when its delta is resolved otherwise. */
  object: PackObject | undefined;
  parent: number;
  depth: number;
  children: readonly number[];
}

export interface PackIndex {
  /** Every object of the pack, by id. */
  readonly objects: ReadonlyMap<ObjectId, PackObject>;
  /** The content of every commit and tree. */
  readonly kept: ReadonlyMap<ObjectId, Uint8Array>;
  /** How many objects are stored as a delta against an earlier offset, and against an object id. */
  readonly deltas: { readonly offset: number; readonly reference: number };
  /** Gives `sink` the content of each wanted object, an object at a time, its pieces in order. */
  readonly read: (wanted: ReadonlySet<ObjectId>, sink: (object: PackObject, offset: number, piece: Uint8Array) => void) => Result<true, PackFailure>;
}

const TYPE_OF_CODE: readonly (ObjectType | undefined)[] = [undefined, 'commit', 'tree', 'blob', 'tag'];
const CODE_OF_TYPE = { commit: 1, tree: 2, blob: 3, tag: 4 } as const;
const MAGIC = utf8Encode('PACK');

const malformed = (detail: string): PackFailure => ({ kind: 'MalformedPack', detail });

function inflateFailure(error: InflateError): PackFailure {
  switch (error.kind) {
    case 'Truncated':
      return malformed('the pack ends inside an object');
    case 'Corrupt':
      return malformed(`an object is not a zlib stream (${error.detail})`);
    case 'TooLong':
      return malformed('an object is longer than the size it declares');
    case 'ChecksumMismatch':
      return malformed('an object fails its zlib checksum');
  }
}

function parseEntry(pack: Uint8Array, offset: number, end: number): Result<Omit<Entry, 'object' | 'parent' | 'depth' | 'children'>, PackFailure> {
  let at = offset;
  const next = (): number => (at < end ? (pack[at++] ?? 0) : -1);
  let byte = next();
  if (byte < 0) return err(malformed('the pack ends before its last object'));
  const code = (byte >> 4) & 7;
  let size = byte & 15;
  let shift = 16;
  while ((byte & 0x80) !== 0) {
    byte = next();
    if (byte < 0) return err(malformed('the pack ends inside an object header'));
    size += (byte & 0x7f) * shift;
    shift *= 128;
    if (!Number.isSafeInteger(size)) return err(malformed('an object size that is not a usable number'));
  }
  const type = TYPE_OF_CODE[code];
  if (type !== undefined) return ok({ offset, stored: { kind: 'Whole', type }, streamSize: size, streamAt: at });
  if (code === 6) {
    byte = next();
    if (byte < 0) return err(malformed('the pack ends inside a delta header'));
    let back = byte & 0x7f;
    while ((byte & 0x80) !== 0) {
      byte = next();
      if (byte < 0) return err(malformed('the pack ends inside a delta header'));
      back = (back + 1) * 128 + (byte & 0x7f);
      if (back > offset) return err({ kind: 'DeltaBaseMissing' });
    }
    if (back === 0 || back > offset) return err({ kind: 'DeltaBaseMissing' });
    return ok({ offset, stored: { kind: 'OffsetDelta', base: offset - back }, streamSize: size, streamAt: at });
  }
  if (code === 7) {
    if (at + 20 > end) return err(malformed('the pack ends inside a delta header'));
    return ok({ offset, stored: { kind: 'ReferenceDelta', base: ObjectId.ofBytes(pack.subarray(at, at + 20)) }, streamSize: size, streamAt: at + 20 });
  }
  return err(malformed(`an object of unknown type ${code}`));
}

/** Reads one of a delta's two leading sizes. */
function deltaSize(delta: Uint8Array, start: number): { readonly value: number; readonly next: number } | undefined {
  let value = 0;
  let shift = 1;
  let at = start;
  for (;;) {
    const byte = delta[at++];
    if (byte === undefined) return undefined;
    value += (byte & 0x7f) * shift;
    shift *= 128;
    if (!Number.isSafeInteger(value)) return undefined;
    if ((byte & 0x80) === 0) return { value, next: at };
  }
}

const invalidDelta = (detail: string): PackFailure => ({ kind: 'DeltaInvalid', detail });

/**
 * Applies a delta to its base. `admit` is asked about the size of the result
 * before any of it is built.
 */
export function applyDelta(base: Uint8Array, delta: Uint8Array, admit: (size: number) => PackFailure | undefined): Result<Uint8Array, PackFailure> {
  const baseSize = deltaSize(delta, 0);
  if (baseSize === undefined) return err(invalidDelta('it ends inside its header'));
  const resultSize = deltaSize(delta, baseSize.next);
  if (resultSize === undefined) return err(invalidDelta('it ends inside its header'));
  if (baseSize.value !== base.length) return err(invalidDelta('it was made for a base of another size'));
  const refused = admit(resultSize.value);
  if (refused !== undefined) return err(refused);
  const out = new Uint8Array(resultSize.value);
  let written = 0;
  let at = resultSize.next;
  while (at < delta.length) {
    const instruction = delta[at++] ?? 0;
    if ((instruction & 0x80) !== 0) {
      let from = 0;
      let length = 0;
      for (let i = 0; i < 4; i++) {
        if ((instruction & (1 << i)) === 0) continue;
        const byte = delta[at++];
        if (byte === undefined) return err(invalidDelta('it ends inside a copy'));
        from += byte * 2 ** (8 * i);
      }
      for (let i = 0; i < 3; i++) {
        if ((instruction & (0x10 << i)) === 0) continue;
        const byte = delta[at++];
        if (byte === undefined) return err(invalidDelta('it ends inside a copy'));
        length += byte * 2 ** (8 * i);
      }
      if (length === 0) length = 0x10000;
      if (from + length > base.length) return err(invalidDelta('it copies from outside its base'));
      if (written + length > out.length) return err(invalidDelta('it produces more than it declares'));
      out.set(base.subarray(from, from + length), written);
      written += length;
    } else if (instruction !== 0) {
      if (at + instruction > delta.length) return err(invalidDelta('it ends inside an insert'));
      if (written + instruction > out.length) return err(invalidDelta('it produces more than it declares'));
      out.set(delta.subarray(at, at + instruction), written);
      at += instruction;
      written += instruction;
    } else {
      return err(invalidDelta('it holds a reserved instruction'));
    }
  }
  if (written !== out.length) return err(invalidDelta('it produces less than it declares'));
  return ok(out);
}

function collect(pack: Uint8Array, entry: Entry): Result<Uint8Array, PackFailure> {
  const out = new Uint8Array(entry.streamSize);
  let at = 0;
  const inflated = inflateZlib(pack, entry.streamAt, entry.streamSize, (piece) => {
    out.set(piece, at);
    at += piece.length;
  });
  if (!inflated.ok) return err(inflateFailure(inflated.error));
  return ok(out);
}

interface Frame {
  readonly index: number;
  readonly bytes: Uint8Array;
  next: number;
}

/**
 * Rebuilds the objects stored as deltas under `root`, each once, and shows
 * each to `visit` with its content. `childrenOf` is asked after an object was
 * visited. A base is let go before its last child's own children are built, so
 * a chain of deltas holds two objects at a time, not the whole chain.
 */
function resolve(
  pack: Uint8Array,
  entries: readonly Entry[],
  root: number,
  rootBytes: Uint8Array,
  childrenOf: (index: number) => readonly number[],
  admit: (parent: number, child: number, size: number) => PackFailure | undefined,
  visit: (index: number, parent: number, bytes: Uint8Array) => void,
): PackFailure | undefined {
  const stack: Frame[] = [{ index: root, bytes: rootBytes, next: 0 }];
  for (;;) {
    const frame = stack[stack.length - 1];
    if (frame === undefined) return undefined;
    const children = childrenOf(frame.index);
    const child = children[frame.next];
    frame.next += 1;
    if (frame.next >= children.length) stack.pop();
    if (child === undefined) continue;
    const entry = entries[child];
    if (entry === undefined) throw new Error('pack: a child that is not an entry');
    const delta = collect(pack, entry);
    if (!delta.ok) return delta.error;
    const built = applyDelta(frame.bytes, delta.value, (size) => admit(frame.index, child, size));
    if (!built.ok) return built.error;
    visit(child, frame.index, built.value);
    if (childrenOf(child).length > 0) stack.push({ index: child, bytes: built.value, next: 0 });
  }
}

/** Checks a pack and finds every object in it. */
export function indexPack(pack: Uint8Array, limits: PackLimits): Result<PackIndex, PackFailure> {
  if (pack.length < 32 || !bytesEqual(pack.subarray(0, 4), MAGIC)) return err(malformed('it does not start as a pack'));
  const word = (at: number): number => (((pack[at] ?? 0) << 24) | ((pack[at + 1] ?? 0) << 16) | ((pack[at + 2] ?? 0) << 8) | (pack[at + 3] ?? 0)) >>> 0;
  if (word(4) !== 2) return err(malformed(`it is pack version ${word(4)}, and only version 2 is read`));
  const count = word(8);
  const end = pack.length - 20;
  const sum = sha1();
  sum.update(pack.subarray(0, end));
  if (!bytesEqual(sum.digest(), pack.subarray(end))) return err({ kind: 'PackChecksumMismatch' });

  let unpacked = 0;
  /** Counts `size` bytes against the limits before they are produced. */
  const charge = (size: number): PackFailure | undefined => {
    if (size > limits.maxObjectBytes) return { kind: 'ObjectTooLarge', size, limit: limits.maxObjectBytes };
    unpacked += size;
    return unpacked > limits.maxUnpackedBytes ? { kind: 'UnpackedTooLarge', limit: limits.maxUnpackedBytes } : undefined;
  };

  const entries: Entry[] = [];
  const byOffset = new Map<number, number>();
  const objects = new Map<ObjectId, PackObject>();
  const indexOf = new Map<ObjectId, number>();
  const kept = new Map<ObjectId, Uint8Array>();
  const waitingForId = new Map<ObjectId, number[]>();
  const waitingForOffset = new Map<number, number[]>();
  const waitFor = <K>(waiting: Map<K, number[]>, base: K, index: number): void => {
    const list = waiting.get(base);
    if (list === undefined) waiting.set(base, [index]);
    else list.push(index);
  };
  const known = (index: number, object: PackObject, content: Uint8Array | undefined): void => {
    if (objects.has(object.id)) return;
    objects.set(object.id, object);
    indexOf.set(object.id, index);
    if (content !== undefined) kept.set(object.id, content);
  };

  let at = 12;
  for (let index = 0; index < count; index++) {
    const parsed = parseEntry(pack, at, end);
    if (!parsed.ok) return parsed;
    const refused = charge(parsed.value.streamSize);
    if (refused !== undefined) return err(refused);
    const { stored, streamSize, streamAt } = parsed.value;
    const entry: Entry = { ...parsed.value, object: undefined, parent: -1, depth: 0, children: [] };
    byOffset.set(at, index);
    if (stored.kind === 'Whole') {
      const hasher = objectHasher(stored.type, streamSize);
      const keep = stored.type === 'commit' || stored.type === 'tree' ? new Uint8Array(streamSize) : undefined;
      let filled = 0;
      const inflated = inflateZlib(pack.subarray(0, end), streamAt, streamSize, (piece) => {
        hasher.update(piece);
        keep?.set(piece, filled);
        filled += piece.length;
      });
      if (!inflated.ok) return err(inflateFailure(inflated.error));
      if (inflated.value.size !== streamSize) return err(malformed('an object is shorter than the size it declares'));
      entry.object = { id: ObjectId.ofBytes(hasher.digest()), type: stored.type, size: streamSize };
      known(index, entry.object, keep);
      at = inflated.value.next;
    } else {
      const inflated = inflateZlib(pack.subarray(0, end), streamAt, streamSize, () => undefined);
      if (!inflated.ok) return err(inflateFailure(inflated.error));
      if (inflated.value.size !== streamSize) return err(malformed('a delta is shorter than the size it declares'));
      // Added to the base's list in place: a list copied for each delta took time quadratic in the deltas on one base.
      if (stored.kind === 'OffsetDelta') waitFor(waitingForOffset, stored.base, index);
      else waitFor(waitingForId, stored.base, index);
      at = inflated.value.next;
    }
    entries.push(entry);
  }
  if (at !== end) return err(malformed('there is data after its last object'));
  for (const offset of waitingForOffset.keys()) {
    if (!byOffset.has(offset)) return err({ kind: 'DeltaBaseMissing' });
  }

  /** The deltas made against an object, claimed by the first entry that holds it. */
  const claim = (index: number): readonly number[] => {
    const entry = entries[index];
    if (entry === undefined || entry.object === undefined) throw new Error('pack: children of an object that is not known');
    const byId = waitingForId.get(entry.object.id) ?? [];
    waitingForId.delete(entry.object.id);
    entry.children = [...(waitingForOffset.get(entry.offset) ?? []), ...byId];
    return entry.children;
  };
  const childrenOf = (index: number): readonly number[] => entries[index]?.children ?? [];

  for (let index = 0; index < entries.length; index++) {
    const root = entries[index];
    if (root === undefined || root.stored.kind !== 'Whole' || root.object === undefined) continue;
    if (claim(index).length === 0) continue;
    const type = root.object.type;
    let bytes = kept.get(root.object.id);
    if (bytes === undefined) {
      const content = collect(pack, root);
      if (!content.ok) return content;
      bytes = content.value;
    }
    const failed = resolve(
      pack,
      entries,
      index,
      bytes,
      childrenOf,
      (parent, child, size) => {
        const depth = (entries[parent]?.depth ?? 0) + 1;
        if (depth > limits.maxDeltaDepth) return { kind: 'DeltaTooDeep', limit: limits.maxDeltaDepth };
        const entry = entries[child];
        if (entry !== undefined) entry.depth = depth;
        return charge(size);
      },
      (child, parent, built) => {
        const entry = entries[child];
        if (entry === undefined) return;
        entry.parent = parent;
        entry.object = { id: objectId(type, built), type, size: built.length };
        known(child, entry.object, type === 'commit' || type === 'tree' ? built : undefined);
        claim(child);
      },
    );
    if (failed !== undefined) return err(failed);
  }
  if (entries.some((entry) => entry.object === undefined)) return err({ kind: 'DeltaBaseMissing' });

  const read = (wanted: ReadonlySet<ObjectId>, sink: (object: PackObject, offset: number, piece: Uint8Array) => void): Result<true, PackFailure> => {
    const needed = new Set<number>();
    const wantedDeltas = new Set<number>();
    const neededChildren = new Map<number, readonly number[]>();
    const neededOf = (parent: number): readonly number[] => {
      const found = neededChildren.get(parent);
      if (found !== undefined) return found;
      const made = childrenOf(parent).filter((child) => needed.has(child));
      neededChildren.set(parent, made);
      return made;
    };
    for (const id of wanted) {
      const index = indexOf.get(id);
      const entry = index === undefined ? undefined : entries[index];
      if (index === undefined || entry === undefined || entry.object === undefined) throw new Error(`pack: ${id} is not in the pack`);
      const object = entry.object;
      if (entry.stored.kind === 'Whole') {
        let offset = 0;
        const inflated = inflateZlib(pack, entry.streamAt, entry.streamSize, (piece) => {
          sink(object, offset, piece);
          offset += piece.length;
        });
        if (!inflated.ok) return err(inflateFailure(inflated.error));
        continue;
      }
      wantedDeltas.add(index);
      for (let up = index; up !== -1 && !needed.has(up); up = entries[up]?.parent ?? -1) needed.add(up);
    }
    for (let index = 0; index < entries.length; index++) {
      const root = entries[index];
      if (root === undefined || root.stored.kind !== 'Whole' || !needed.has(index)) continue;
      const content = collect(pack, root);
      if (!content.ok) return content;
      const failed = resolve(
        pack,
        entries,
        index,
        content.value,
        neededOf,
        () => undefined,
        (child, _parent, built) => {
          const object = entries[child]?.object;
          if (object !== undefined && wantedDeltas.has(child)) sink(object, 0, built);
        },
      );
      if (failed !== undefined) return err(failed);
    }
    return ok(true);
  };

  const deltas = {
    offset: entries.filter((entry) => entry.stored.kind === 'OffsetDelta').length,
    reference: entries.filter((entry) => entry.stored.kind === 'ReferenceDelta').length,
  };
  return ok({ objects, kept, deltas, read });
}

// --- writing ---------------------------------------------------------------------

export interface PackBuilder {
  /** Adds an object, stored whole. `content` is not copied and must not change afterwards. */
  readonly add: (type: ObjectType, content: Uint8Array) => void;
  /** The size the finished pack will have. */
  readonly size: () => number;
  readonly finish: () => Uint8Array;
}

export function packBuilder(): PackBuilder {
  const parts: Uint8Array[] = [];
  let count = 0;
  let bytes = 12 + 20;
  const push = (part: Uint8Array): void => {
    parts.push(part);
    bytes += part.length;
  };
  return {
    add: (type, content) => {
      const header: number[] = [];
      let size = content.length;
      let first = (CODE_OF_TYPE[type] << 4) | (size & 15);
      size = Math.floor(size / 16);
      while (size > 0) {
        header.push(first | 0x80);
        first = size & 0x7f;
        size = Math.floor(size / 128);
      }
      header.push(first);
      push(Uint8Array.from(header));
      for (const part of zlibStored(content)) push(part);
      count += 1;
    },
    size: () => bytes,
    finish: () => {
      const head = Uint8Array.of(0x50, 0x41, 0x43, 0x4b, 0, 0, 0, 2, (count >>> 24) & 255, (count >>> 16) & 255, (count >>> 8) & 255, count & 255);
      const sum = sha1();
      sum.update(head);
      for (const part of parts) sum.update(part);
      return concatBytes([head, ...parts, sum.digest()]);
    },
  };
}
