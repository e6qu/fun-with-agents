// What is stored about an agent so that it can be rebuilt on every start: for
// the main agent its starting layer, for a delegated agent its parent and
// brief. Parameters themselves are never stored; they are recomputed from
// configuration, so no agent's authority outlives a change of configuration.

import type { ActorId, Brief, LayerId } from '@fwa/core';
import { integer, tagged, wire } from '@fwa/codec';
import type { Codec } from '@fwa/codec';

export type ActorSpec =
  | { readonly kind: 'Root'; readonly layer: LayerId }
  | { readonly kind: 'Child'; readonly parent: ActorId; readonly brief: Brief; readonly layer: LayerId; readonly depth: number };

export const actorSpec: Codec<ActorSpec> = tagged<ActorSpec, 'kind'>('kind', {
  Root: { layer: wire.layerId },
  Child: { parent: wire.actorId, brief: wire.brief, layer: wire.layerId, depth: integer },
});
