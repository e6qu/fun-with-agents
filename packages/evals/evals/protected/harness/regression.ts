// Regression cases (17.1): handing a case to the revision under evaluation to
// replay on its own core, and deciding from what comes back. Also how a case
// is made from a recorded session, so a fixed bug becomes a case by recording
// and not by hand.

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ActorId, err, ok } from '@fwa/core';
import type { NonEmptyArray, Result } from '@fwa/core';
import { parseJson } from '@fwa/codec';
import { readSqliteStore } from '@fwa/host-node';
import type { BugRecord } from '@fwa/self';
import { replayReply, replayRequest } from '../../src/drivers/driver-request.ts';
import { applyConfigChanges, decideReplay } from '../pure/index.ts';
import type { ConfigChange, Outcome, RegressionCase } from '../pure/index.ts';

function failed(detail: string): Outcome {
  return { kind: 'Failed', reasons: [{ kind: 'ReplayFailed', detail }] };
}

/**
 * Why a process of the agent's code ended, from what it wrote: its error if it
 * names one, and otherwise its last lines. A stack trace's tail says nothing.
 */
export function whyEnded(stderr: string): string {
  const lines = stderr.split('\n').map((line) => line.trim()).filter((line) => line !== '');
  // Node prints "Error: ...", Deno "error: Uncaught (in promise) Error: ...".
  const errors = lines.filter((line) => /(^|\s)[A-Za-z]*Error: /.test(line));
  return (errors.length > 0 ? errors.slice(-1) : lines.slice(-3)).join(' | ');
}

/** Runs the replay process on a request file and gives back what it printed. */
export type ReplayProcess = (requestFile: string) => Promise<{ readonly code: number | null; readonly stdout: string; readonly stderr: string }>;

/**
 * Replays one case against the core of the revision under evaluation, under
 * the evaluation's configuration with the case's changes. A case that cannot
 * be replayed has failed: it is never skipped.
 */
export async function replayRegression(configText: string, kase: RegressionCase, requestFile: string, run: ReplayProcess): Promise<Outcome> {
  const reproduction = kase.bug.reproduction.value;
  if (reproduction.kind !== 'CoreMessage') return failed('the bug record holds a description, not a message to replay');
  const changed = applyConfigChanges(configText, kase.config);
  if (!changed.ok) return failed(changed.error);
  writeFileSync(
    requestFile,
    replayRequest.encode({
      configText: changed.value,
      actor: reproduction.actor,
      spec: kase.spec,
      identity: kase.bug.build,
      events: kase.log.filter((recorded) => recorded.seq <= reproduction.foldThrough).map((recorded) => recorded.body),
      message: reproduction.message,
    }),
  );
  const ended = await run(requestFile);
  if (ended.code !== 0) return failed(`the replay process ended with ${ended.code === null ? 'a signal' : `exit code ${ended.code}`}: ${whyEnded(ended.stderr)}`);
  const reply = parseJson(replayReply, ended.stdout.trim());
  if (!reply.ok) return failed(`the replay process printed something that is not a reply (at ${reply.error.path})`);
  const replayed: Result<readonly string[], string> =
    reply.value.kind === 'Replayed' ? ok(reply.value.events) : err(reply.value.kind === 'Faulted' ? `the core faulted: ${reply.value.detail}` : `the case could not be replayed: ${reply.value.detail}`);
  return decideReplay(kase.expect, replayed);
}

export interface CaseSource {
  /** The directory of the recorded session. */
  readonly directory: string;
  readonly id: string;
  readonly title: string;
  readonly fixedIn: string;
  /** The bug record, with a `CoreMessage` reproduction. */
  readonly bug: BugRecord;
  readonly config: readonly ConfigChange[];
  readonly expect: NonEmptyArray<string>;
}

/** Makes a case from a recorded session: the actor's stored spec and its log up to the bug's position. */
export function recordRegressionCase(source: CaseSource): RegressionCase {
  const reproduction = source.bug.reproduction.value;
  if (reproduction.kind !== 'CoreMessage') throw new Error('a regression case needs a bug record with a message to replay');
  const actor = ActorId.parse(reproduction.actor);
  if (!actor.ok) throw new Error('bad actor id');
  // Only read, and closed after: the recorded session is not changed by making a case of it.
  return readSqliteStore(join(source.directory, 'session.sqlite'), (store) => {
    const record = store.listActors().find((candidate) => candidate.id === actor.value);
    if (record === undefined) throw new Error(`the recorded session has no actor "${actor.value}"`);
    return {
      id: source.id,
      title: source.title,
      fixedIn: source.fixedIn,
      bug: source.bug,
      spec: record.spec,
      config: source.config,
      log: store.readEvents(actor.value, 0, reproduction.foldThrough).map((stored) => ({ seq: stored.seq, body: stored.body })),
      expect: source.expect,
    };
  });
}
