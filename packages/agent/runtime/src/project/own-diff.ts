// The session's side of the `diff` tool (30.3): which layer an agent's own is
// compared against, walked one file at a time with the comparison `fwa diff`
// and the turn diffs use. Nothing here writes.

import { agentSnapshots, err, latestImport, ok } from '@fwa/core';
import type { AgentEvent, AgentSnapshot, DiffReview, FilePair, LayerId, Result } from '@fwa/core';
import type { CallContext, DiffAgainst } from '@fwa/tools';
import type { Project } from './project.ts';

/** What the comparison needs of the session, for the calling agent. */
export interface OwnDiffHost {
  readonly project: Project;
  /** The calling agent's log, up to the call. */
  readonly events: () => readonly AgentEvent[];
  /** The layer a spawned agent was forked from, as the session's agents view finds it (32.3). */
  readonly forkBase: () => Result<LayerId, string>;
}

/** Visits the files the calling agent's layer changed since `against`; answers what that was, in words. */
export async function ownChanges(host: OwnDiffHost, call: CallContext, against: DiffAgainst, visit: (pair: FilePair) => void, review?: DiffReview): Promise<Result<string, string>> {
  const found = await comparedWith(host, call, against);
  if (!found.ok) return found;
  const [since, base] = found.value;
  // Nothing imported: every file of the layer is new.
  const walked = review ? await host.project.review(call.layer, base, review)
    : await host.project.eachPair(call.layer, base, visit);
  return walked.ok ? ok(since) : err(`cannot compare with ${since}: ${walked.error}`);
}

/** What `against` is, in words, and its layer; none for the empty workspace. */
async function comparedWith(host: OwnDiffHost, call: CallContext, against: DiffAgainst): Promise<Result<readonly [string, LayerId | undefined], string>> {
  // Only the main agent is a root: its turns are the session's, and so is what was imported (30.1, 30.4).
  const root = call.parameters.task.kind === 'Root';
  switch (against.kind) {
    case 'Base': {
      if (!root) {
        const base = host.forkBase();
        return base.ok ? ok(['your parent\'s layer when you started', base.value]) : err(`no base to compare with: ${base.error}`);
      }
      const imported = latestImport(host.events());
      return imported.kind === 'Some' && imported.value.move.kind === 'Imported' ? ok([`the import of ${imported.value.move.source}`, imported.value.move.sealed]) : ok(['the empty workspace (nothing was imported)', undefined]);
    }
    case 'Turn': {
      if (!root) return err('only the main agent has turns; use Base or Snapshot');
      const held = await host.project.heldTurn(against.turn, 'compared against', 'turns are counted from 1');
      return held.ok ? ok([`turn ${against.turn} opened`, held.value.start]) : held;
    }
    case 'Snapshot': {
      // An id names one snapshot; a label may have been given to several.
      const taken = agentSnapshots(host.events());
      const named = (snapshot: AgentSnapshot): string => `snapshot ${snapshot.layer} ("${snapshot.label}")`;
      const byId = taken.filter((snapshot) => snapshot.layer === against.name);
      const found = byId.length > 0 ? byId : taken.filter((snapshot) => snapshot.label === against.name);
      const [only] = found;
      if (only !== undefined && found.length === 1) return ok([named(only), only.layer]);
      return err(`"${against.name}" ${only === undefined ? 'names none' : 'labels several'} of your snapshots; yours, by id: ${taken.map(named).join(', ') || 'none'}`);
    }
  }
}
