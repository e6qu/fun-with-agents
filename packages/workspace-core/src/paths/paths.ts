// Path arithmetic on `WorkspacePath`. Every result is re-checked by the brand's
// own predicate, so no assertion is needed and an over-long path is reported.

import { none, some, WorkspacePath } from '@fwa/core';
import type { Option } from '@fwa/core';

/** `path` relative to `base`, without a leading slash; empty for `base` itself. */
export function relativePath(base: WorkspacePath, path: WorkspacePath): Option<string> {
  if (path === base) return some('');
  if (!WorkspacePath.within(path, base)) return none;
  return some(base === '/' ? path.slice(1) : path.slice(base.length + 1));
}

/** The child `name` of directory `dir`. `None` when the result is not a valid path. */
export function childPath(dir: WorkspacePath, name: string): Option<WorkspacePath> {
  const text = dir === '/' ? `/${name}` : `${dir}/${name}`;
  return WorkspacePath.is(text) ? some(text) : none;
}

/** Moves `path`, which lies within `from`, to the same place within `to`. */
export function rebasePath(path: WorkspacePath, from: WorkspacePath, to: WorkspacePath): Option<WorkspacePath> {
  const relative = relativePath(from, path);
  if (relative.kind === 'None') return none;
  if (relative.value === '') return some(to);
  return childPath(to, relative.value);
}

/** Proper ancestors of `path` below the root, nearest first. */
export function ancestorsOf(path: WorkspacePath): readonly WorkspacePath[] {
  const out: WorkspacePath[] = [];
  let current = WorkspacePath.parent(path);
  while (current !== '/' && current !== path) {
    out.push(current);
    const next = WorkspacePath.parent(current);
    if (next === current) break;
    current = next;
  }
  return out;
}

function orderKey(unit: number): number {
  // Maps UTF-16 code units so that comparing them orders by code point, which
  // is also the byte order of UTF-8 and so the order the store returns rows in.
  if (unit < 0xd800) return unit;
  return unit >= 0xe000 ? unit - 0x800 : unit + 0x2000;
}

/** Path order: by code point, the same order as the UTF-8 bytes. */
export function comparePaths(a: string, b: string): number {
  const shared = Math.min(a.length, b.length);
  for (let i = 0; i < shared; i++) {
    const x = a.charCodeAt(i);
    const y = b.charCodeAt(i);
    if (x !== y) return orderKey(x) < orderKey(y) ? -1 : 1;
  }
  if (a.length === b.length) return 0;
  return a.length < b.length ? -1 : 1;
}
