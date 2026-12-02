// What a workspace's `/self` mount holds against what the running build puts
// there (design 16, X2), and the record made each time a build's mounts are
// installed. Pure: a host lists the workspace, writes to it and keeps the log.

import { err, hashText } from '@fwa/core';
import type { Identity, Millis, Option, Sha256, WorkspacePath } from '@fwa/core';
import { fields, integer, literal, optional, parseError, parseJson, tagged, wire } from '@fwa/codec';
import type { Codec } from '@fwa/codec';
import { buildIdentityCodec as identity } from './manifest.ts';

/** One entry beneath a mount. A file is known by the hash a workspace gives its content. */
export type MountEntry =
  | { readonly kind: 'Directory'; readonly path: WorkspacePath }
  | { readonly kind: 'File'; readonly path: WorkspacePath; readonly hash: Sha256 };

export type MountDifference =
  | { readonly kind: 'Missing'; readonly path: WorkspacePath }
  | { readonly kind: 'Unexpected'; readonly path: WorkspacePath }
  | { readonly kind: 'Changed'; readonly path: WorkspacePath };

export type MountCheck =
  /** No manifest is there: nothing was installed yet. */
  | { readonly kind: 'NoManifest' }
  /** The manifest is not the running build's. */
  | { readonly kind: 'OtherBuild' }
  /** The manifest is the running build's, and so is everything beside it. */
  | { readonly kind: 'Intact' }
  /** The manifest is the running build's, and something beside it is not what that manifest says (X2). */
  | { readonly kind: 'Altered'; readonly differences: readonly MountDifference[] };

function same(a: MountEntry, b: MountEntry): boolean {
  if (a.kind === 'Directory') return b.kind === 'Directory';
  return b.kind === 'File' && a.hash === b.hash;
}

/**
 * Compares what a mount holds with what the running build would put there.
 * The manifest names the build and hashes the rest, so it is looked at first:
 * a different manifest is another build's mount, to be replaced; the same
 * manifest with different content beside it is a fault.
 */
export function checkMount(manifest: WorkspacePath, expected: readonly MountEntry[], found: readonly MountEntry[]): MountCheck {
  const stored = found.find((entry) => entry.path === manifest);
  if (stored === undefined) return { kind: 'NoManifest' };
  const wanted = new Map(expected.map((entry) => [entry.path, entry]));
  const ours = wanted.get(manifest);
  if (ours === undefined || !same(stored, ours)) return { kind: 'OtherBuild' };
  const differences: MountDifference[] = [];
  const seen = new Set<WorkspacePath>();
  for (const entry of found) {
    seen.add(entry.path);
    const want = wanted.get(entry.path);
    if (want === undefined) differences.push({ kind: 'Unexpected', path: entry.path });
    else if (!same(entry, want)) differences.push({ kind: 'Changed', path: entry.path });
  }
  for (const entry of expected) if (!seen.has(entry.path)) differences.push({ kind: 'Missing', path: entry.path });
  if (differences.length === 0) return { kind: 'Intact' };
  return { kind: 'Altered', differences: differences.sort(byPath) };
}

function byPath(a: { readonly path: WorkspacePath }, b: { readonly path: WorkspacePath }): number {
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}

/**
 * One hash of every entry beneath the mounts, whatever order they are listed
 * in. Two listings have the same digest exactly when `checkMount` finds nothing
 * between them. A record keeps the digest of what it installed, so that an open
 * of the same build need not work out the hash of every file again (6.2).
 */
export function mountDigest(entries: readonly MountEntry[]): Sha256 {
  // Each path is given with its length, so that no path can be read as the end of one entry and the start of the next.
  const lines = [...entries].sort(byPath).map((entry) => (entry.kind === 'File' ? `F ${entry.hash} ${entry.path.length}:${entry.path}` : `D ${entry.path.length}:${entry.path}`));
  return hashText(lines.join('\n'));
}

/** A build, as far as a record needs to name it. */
export interface BuildRef {
  readonly identity: Identity;
  /** The hash of its whole source tree, as its manifest gives it. */
  readonly source: Sha256;
  /** The hash of its manifest as the manifest's codec encodes it. Two builds are one build when this is the same. */
  readonly manifest: Sha256;
  /**
   * The hash a workspace gives `/self/manifest.json` when it holds that
   * manifest. Kept so that an open of the same build can compare the file
   * without making its text again, which is several megabytes.
   */
  readonly stored: Sha256;
  /**
   * How the workspace cut content into chunks when `stored` was worked out
   * (6.2): the same bytes cut otherwise have another hash. None in a record
   * made before chunks were cut by their content.
   */
  readonly chunking: Option<{ readonly minBytes: number; readonly averageBytes: number; readonly maxBytes: number }>;
  /**
   * The `mountDigest` of what `/self` and `/tools` hold with this build's
   * content cut that way. None in a record made before chunks were cut by
   * their content.
   */
  readonly mounts: Option<Sha256>;
}

/** What the mounts held before a build's content was installed. */
export type Replaced =
  | { readonly kind: 'Nothing' }
  | { readonly kind: 'Build'; readonly identity: Identity; readonly source: Sha256 }
  /** A manifest was there that cannot be read as one, not even for its build's name. */
  | { readonly kind: 'UnreadableManifest' }
  /**
   * The installation was cut short after the workspace had the content and
   * before this record was made, and no earlier record says what was there.
   */
  | { readonly kind: 'Unknown' };

/**
 * The one event of a session's `self` log: the workspace's read-only mounts
 * were given this build's content. Written after the workspace has them.
 */
export interface SelfInstalled {
  readonly kind: 'self_installed';
  readonly seq: number;
  readonly at: Millis;
  readonly build: BuildRef;
  readonly replaced: Replaced;
}

export const SELF_EVENT_VERSION = 1;

export const selfEventCodec: Codec<SelfInstalled> = fields<SelfInstalled>({
  kind: literal('self_installed'),
  seq: integer,
  at: wire.millis,
  build: fields<BuildRef>({
    identity,
    source: wire.sha256,
    manifest: wire.sha256,
    stored: wire.sha256,
    chunking: optional(fields({ minBytes: integer, averageBytes: integer, maxBytes: integer })),
    mounts: optional(wire.sha256),
  }),
  replaced: tagged<Replaced, 'kind'>('kind', {
    Nothing: {},
    Build: { identity, source: wire.sha256 },
    UnreadableManifest: {},
    Unknown: {},
  }),
});

interface StoredBuild {
  readonly identity: Identity;
  readonly source: Sha256;
}

/**
 * Reads from a manifest only what names its build. A manifest another build
 * wrote may differ from this build's in every other field, so the manifest
 * codec is not the one to read it with.
 */
const storedBuild: Codec<StoredBuild> = {
  shape: { kind: 'Unknown' },
  read: (input, path) => {
    if (typeof input !== 'object' || input === null) return err(parseError(path, 'a manifest', input));
    const named = identity.read('identity' in input ? input.identity : undefined, `${path}.identity`);
    if (!named.ok) return named;
    const source = 'source' in input ? input.source : undefined;
    const hash = wire.sha256.read(typeof source === 'object' && source !== null && 'hash' in source ? source.hash : undefined, `${path}.source.hash`);
    if (!hash.ok) return hash;
    return { ok: true, value: { identity: named.value, source: hash.value } };
  },
  encode: (value) => `{"identity":${identity.encode(value.identity)},"source":{"hash":${wire.sha256.encode(value.source)}}}`,
};

/** Which build wrote the manifest whose text this is. */
export function replacedBuild(manifestText: string): Replaced {
  const parsed = parseJson(storedBuild, manifestText);
  return parsed.ok ? { kind: 'Build', identity: parsed.value.identity, source: parsed.value.source } : { kind: 'UnreadableManifest' };
}
