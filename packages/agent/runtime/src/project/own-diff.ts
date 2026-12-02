// The session's side of the `diff` tool (30.3): which layer an agent's own is
// compared against, walked one file at a time with the comparison `fwa diff`
// and the turn diffs use. Nothing here writes.

import { agentSnapshots, err, latestImport, ok } from '@fwa/core';
import type { ActorId, AgentEvent, AgentSnapshot, FilePair, LayerId, Result } from '@fwa/core';
import type { CallContext, DiffAgainst } from '@fwa/tools';
import type { Project } from './project.ts';

/** What the comparison needs of the session. */
export interface OwnDiffHost {
  readonly project: Project;
  /** An agent's whole log. */
  readonly events: (actor: ActorId) => readonly AgentEvent[];
  /** The layer a spawned agent was forked from, as the session's agents view finds it (32.3). */
  readonly forkBase: (actor: ActorId) => Result<LayerId, string>;
}

type Walk = (layer: LayerId, visit: (pair: FilePair) => void) => Promise<Result<number, string>>;

/** Visits the files the calling agent's layer changed since `against`; answers what that was, in words. */
export async function ownChanges(host: OwnDiffHost, call: CallContext, against: DiffAgainst, visit: (pair: FilePair) => void): Promise<Result<string, string>> {
  const found = await comparedWith(host, call, against);
  if (!found.ok) return found;
  const walked = await found.value.walk(call.layer, visit);
  return walked.ok ? ok(found.value.since) : err(`cannot compare with ${found.value.since}: ${walked.error}`);
}

async function comparedWith(host: OwnDiffHost, call: CallContext, against: DiffAgainst): Promise<Result<{ readonly since: string; readonly walk: Walk }, string>> {
  const project = host.project;
  const between = (base: LayerId): Walk => (layer, visit) => project.eachPair(layer, base, visit);
  // Only the main agent is a root: its turns are the session's, and so is what was imported (30.1, 30.4).
  const root = call.parameters.task.kind === 'Root';
  switch (against.kind) {
    case 'Base': {
      if (!root) {
        const base = host.forkBase(call.agent);
        return base.ok ? ok({ since: 'your parent\'s layer when you started', walk: between(base.value) }) : err(`no base to compare with: ${base.error}`);
      }
      const imported = latestImport(host.events(call.agent));
      if (imported.kind === 'Some' && imported.value.move.kind === 'Imported') return ok({ since: `the import of ${imported.value.move.source}`, walk: between(imported.value.move.sealed) });
      return ok({ since: 'the empty workspace (nothing was imported)', walk: (layer, visit) => project.eachFile(layer, visit) });
    }
    case 'Turn': {
      if (!root) return err('only the main agent has turns; use Base or Snapshot');
      const start = await project.turnStart(against.turn);
      return start.ok ? ok({ since: `turn ${against.turn} opened`, walk: between(start.value) }) : start;
    }
    case 'Snapshot': {
      // An id names one snapshot; a label may have been given to several.
      const taken = agentSnapshots(host.events(call.agent));
      const named = (snapshot: AgentSnapshot): string => `snapshot ${snapshot.layer} ("${snapshot.label}")`;
      const byId = taken.filter((snapshot) => snapshot.layer === against.name);
      const found = byId.length > 0 ? byId : taken.filter((snapshot) => snapshot.label === against.name);
      const [only] = found;
      if (only !== undefined && found.length === 1) return ok({ since: named(only), walk: between(only.layer) });
      return err(only !== undefined ? `"${against.name}" labels ${found.length} of your snapshots; name one by its id: ${found.map(named).join(', ')}` : `you took no snapshot "${against.name}"; yours: ${taken.map(named).join(', ') || 'none'}`);
    }
  }
}
