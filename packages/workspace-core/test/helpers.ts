import { hashBytes, Millis, utf8Encode, WorkspacePath } from '@fwa/core';
import type { Sha256 } from '@fwa/core';

import { LayerKey } from '../src/index.ts';
import type { PathChange, PathState } from '../src/index.ts';

export function p(text: string): WorkspacePath {
  if (WorkspacePath.is(text)) return text;
  throw new Error(`not a workspace path: ${text}`);
}

export function key(value: number): LayerKey {
  if (LayerKey.is(value)) return value;
  throw new Error(`not a layer key: ${value}`);
}

export function millis(value: number): Millis {
  if (Millis.is(value)) return value;
  throw new Error(`not a time: ${value}`);
}

export function h(text: string): Sha256 {
  return hashBytes(utf8Encode(text));
}

export const absent: PathState = { kind: 'Absent' };

export function file(content: string, layer = 2, mode = 0o644): PathState {
  return {
    kind: 'Present',
    layer: key(layer),
    node: { kind: 'File', mode, size: content.length, mtime: millis(1), hash: h(content) },
  };
}

export function directory(layer = 2, mode = 0o755): PathState {
  return { kind: 'Present', layer: key(layer), node: { kind: 'Directory', mode, mtime: millis(1) } };
}

export function change(path: string, before: PathState, after: PathState): PathChange {
  return { path: p(path), before, after };
}
