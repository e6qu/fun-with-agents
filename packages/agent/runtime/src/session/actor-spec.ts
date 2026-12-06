// What is stored about an actor so that it can be rebuilt on every start: for
// the main agent its starting layer, for a delegated agent its parent, brief
// and inputs, for a workflow its graph. Parameters themselves are never stored;
// they are recomputed from configuration, so no agent's authority outlives a
// change of configuration.
//
// A delegated agent and a workflow also keep the trace they were spawned in
// (OB2), as a W3C traceparent, so their first turn continues it even after a
// restart. Specs stored before traces were kept have none, and start a trace.

import type { ActorId, Brief, DecisionSettings, LayerId, Option, TaskInput, Workflow } from '@fwa/core';
import { integer, list, optional, string, tagged, wire } from '@fwa/codec';
import type { Codec } from '@fwa/codec';

export type ActorSpec =
  | { readonly kind: 'Root'; readonly layer: LayerId }
  /** `parent` is the agent that spawned it, or the workflow it is a node of. */
  | {
      readonly kind: 'Child';
      readonly parent: ActorId;
      readonly brief: Brief;
      readonly layer: LayerId;
      readonly depth: number;
      readonly inputs: readonly TaskInput[];
      readonly trace: Option<string>;
      /** The session's decision settings when it was spawned (27.7). A spec stored before they could change has none: the configuration's. */
      readonly decisions: Option<DecisionSettings>;
    }
  | { readonly kind: 'Workflow'; readonly spawner: ActorId; readonly workflow: Workflow; readonly start: LayerId; readonly depth: number; readonly trace: Option<string> };

export const actorSpec: Codec<ActorSpec> = tagged<ActorSpec, 'kind'>('kind', {
  Root: { layer: wire.layerId },
  Child: { parent: wire.actorId, brief: wire.brief, layer: wire.layerId, depth: integer, inputs: list(wire.taskInput), trace: optional(string), decisions: optional(wire.decisionSettings) },
  Workflow: { spawner: wire.actorId, workflow: wire.workflow, start: wire.layerId, depth: integer, trace: optional(string) },
});
