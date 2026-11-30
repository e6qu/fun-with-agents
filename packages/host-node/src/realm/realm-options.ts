// What the agent tells a realm process when it starts it. Trusted: it comes
// from the parent, on the command line.

import { fields, integer, string, tagged } from '@fwa/codec';
import type { Codec } from '@fwa/codec';

export interface RealmOptions {
  readonly database: string;
  readonly pageCacheBytes: number;
  readonly maxFileBytes: number;
  readonly maxLayerDepth: number;
  readonly stackBytes: number;
  readonly quickjsWasm: string;
  readonly python: { readonly kind: 'NoPython' } | { readonly kind: 'Pyodide'; readonly wasm: string; readonly stdlib: string; readonly lock: string };
  /** The source of the TypeScript compiler, for the TypeScript indexer (22.7). The realm cannot fetch it, so it is told where it is. */
  readonly typescript: { readonly kind: 'NoTypeScript' } | { readonly kind: 'Compiler'; readonly source: string };
  readonly sitePackages: string;
  readonly workspaceMount: string;
}

export const realmOptions: Codec<RealmOptions> = fields<RealmOptions>({
  database: string,
  pageCacheBytes: integer,
  maxFileBytes: integer,
  maxLayerDepth: integer,
  stackBytes: integer,
  quickjsWasm: string,
  python: tagged<RealmOptions['python'], 'kind'>('kind', { NoPython: {}, Pyodide: { wasm: string, stdlib: string, lock: string } }),
  typescript: tagged<RealmOptions['typescript'], 'kind'>('kind', { NoTypeScript: {}, Compiler: { source: string } }),
  sitePackages: string,
  workspaceMount: string,
});

