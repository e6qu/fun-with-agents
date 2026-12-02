// What the agent object tells the workspace facet when it opens the channel to
// it: the first message on the channel. Trusted as a realm process trusts its
// command line, since only the agent object can reach its facet.

import { fields, integer, string } from '@fwa/codec';
import type { Codec } from '@fwa/codec';
import type { Chunking } from '@fwa/workspace-core';

export interface RealmInit {
  readonly pageCacheBytes: number;
  readonly maxFileBytes: number;
  readonly maxLayerDepth: number;
  readonly chunking: Chunking;
  readonly stackBytes: number;
  readonly sitePackages: string;
  readonly workspaceMount: string;
}

export const realmInit: Codec<RealmInit> = fields<RealmInit>({
  pageCacheBytes: integer,
  maxFileBytes: integer,
  maxLayerDepth: integer,
  chunking: fields<Chunking>({ minBytes: integer, averageBytes: integer, maxBytes: integer }),
  stackBytes: integer,
  sitePackages: string,
  workspaceMount: string,
});

/** The address the agent object opens the channel at. The facet answers nothing else. */
export const REALM_CHANNEL_URL = 'https://workspace.invalid/realm';

/** The name of the facet that is the workspace, inside the agent object. */
export const WORKSPACE_FACET = 'workspace';
