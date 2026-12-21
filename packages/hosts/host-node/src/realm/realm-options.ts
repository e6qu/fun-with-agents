// What the agent tells a realm process when it starts it. Trusted: it comes
// from the parent, on the command line.

import { fields, integer, list, string, tagged } from '@fwa/codec';
import type { Codec } from '@fwa/codec';
import type { Chunking } from '@fwa/workspace-core';

export interface RealmOptions {
  readonly database: string;
  readonly pageCacheBytes: number;
  readonly maxFileBytes: number;
  readonly maxLayerDepth: number;
  readonly chunking: Chunking;
  readonly stackBytes: number;
  readonly quickjsWasm: string;
  readonly python: { readonly kind: 'NoPython' } | { readonly kind: 'Pyodide'; readonly wasm: string; readonly stdlib: string; readonly lock: string };
  /**
   * The source of the TypeScript compiler, for the TypeScript indexer (22.7),
   * and its library declaration files, for the type checker (30.3). The realm
   * cannot fetch them, so it is told where they are.
   */
  readonly typescript: { readonly kind: 'NoTypeScript' } | { readonly kind: 'Compiler'; readonly source: string; readonly libraries: readonly string[] };
  /**
   * The WASI tools the realm may run (D5, 7.4): a command name, where its
   * binary is, and the hash that binary must have. The realm checks each hash
   * when it starts and does not start with a binary that differs (S8).
   */
  readonly wasiTools: readonly { readonly name: string; readonly wasm: string; readonly sha256: string }[];
  readonly sitePackages: string;
  readonly workspaceMount: string;
}

export const realmOptions: Codec<RealmOptions> = fields<RealmOptions>({
  database: string,
  pageCacheBytes: integer,
  maxFileBytes: integer,
  maxLayerDepth: integer,
  chunking: fields<Chunking>({ minBytes: integer, averageBytes: integer, maxBytes: integer }),
  stackBytes: integer,
  quickjsWasm: string,
  python: tagged<RealmOptions['python'], 'kind'>('kind', { NoPython: {}, Pyodide: { wasm: string, stdlib: string, lock: string } }),
  typescript: tagged<RealmOptions['typescript'], 'kind'>('kind', { NoTypeScript: {}, Compiler: { source: string, libraries: list(string) } }),
  wasiTools: list(fields({ name: string, wasm: string, sha256: string })),
  sitePackages: string,
  workspaceMount: string,
});


// Passed separately from the public RealmOptions so an existing host can
// keep its initial open settings and tighten the requirement on each wake.
export type RealmRecovery =
  | { readonly kind: 'Reopen' }
  | { readonly kind: 'Match'; readonly root: string }
  | { readonly kind: 'Shared'; readonly root: string };
export const realmRecovery = tagged<RealmRecovery, 'kind'>('kind', { Reopen: {}, Match: { root: string }, Shared: { root: string } });
