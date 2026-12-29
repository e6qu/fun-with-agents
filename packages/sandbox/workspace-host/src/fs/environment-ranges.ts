// A completed upload holds the changed blocks concatenated in destination
// order. Missing blocks must already exist in the checked-out version.
import { ENVIRONMENT_BLOCK_BYTES as BLOCK } from '@fwa/ports';
import type { EnvironmentRanges } from '@fwa/ports';

export function packedRanges(original: number, staged: number, { size, offsets }: EnvironmentRanges) {
  if (!Number.isSafeInteger(size) || size < 0) return undefined;
  const packed = new Map<number, number>();
  let total = 0;
  let previous = -1;
  let covered = original;
  for (const offset of offsets) {
    if (!Number.isSafeInteger(offset) || offset <= previous || offset % BLOCK || offset >= size || offset > covered) return undefined;
    const length = Math.min(BLOCK, size - offset);
    packed.set(offset, total);
    total += length;
    previous = offset;
    covered = Math.max(covered, offset + length);
  }
  if (total !== staged || covered < size) return undefined;
  return {
    spans: offsets.map(start => ({ start, end: Math.min(start + BLOCK, size) })),
    // A content-defined chunk can cross transfer block boundaries.
    overlay(position: number, out: Uint8Array, read: (offset: number, length: number) => Uint8Array) {
      const end = position + out.length;
      for (let block = position - position % BLOCK; block < end; block += BLOCK) {
        const offset = packed.get(block);
        if (offset === undefined) continue;
        const from = Math.max(block, position);
        out.set(read(offset + from - block, Math.min(end, block + BLOCK) - from), from - position);
      }
    },
  };
}
