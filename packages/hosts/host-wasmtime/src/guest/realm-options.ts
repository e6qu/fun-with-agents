// What the agent tells a realm it starts (7.3): the limits of the filesystem
// and where Python's packages and the working tree are. Sent as text through
// the host, and parsed by the realm like every message it is given (19.2).

import { fields, integer, string } from '@fwa/codec';
import type { Codec } from '@fwa/codec';

export interface RealmOptions {
  readonly pageCacheBytes: number;
  readonly maxFileBytes: number;
  readonly maxLayerDepth: number;
  readonly chunking: { readonly minBytes: number; readonly averageBytes: number; readonly maxBytes: number };
  readonly stackBytes: number;
  readonly sitePackages: string;
  readonly workspaceMount: string;
}

export const realmOptions: Codec<RealmOptions> = fields<RealmOptions>({
  pageCacheBytes: integer,
  maxFileBytes: integer,
  maxLayerDepth: integer,
  chunking: fields({ minBytes: integer, averageBytes: integer, maxBytes: integer }),
  stackBytes: integer,
  sitePackages: string,
  workspaceMount: string,
});

/** The database the host keeps for the realm. The agent cannot open it. */
export const WORKSPACE_DATABASE = 'workspace.sqlite';
/** The agent's event log and its project memory (D31). The realm cannot open either. */
export const SESSION_DATABASE = 'session.sqlite';
export const FACTS_DATABASE = 'facts.sqlite';
