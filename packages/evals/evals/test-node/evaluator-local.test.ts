// The Local evaluator end to end (17.3, 18.3, X12): a session in `propose`
// mode, with the scripted model and the repository host's stand-in under the
// real egress proxy, pushes a change; the evaluator the command line builds
// reads the changed files from the host and starts this checkout's harness in
// a process of its own; the harness builds the unchanged agent from this
// repository's history and the candidate from it and those files, runs the
// scripted reference runs on both and writes the verdict; the session reads
// it. The scripted runs solve every task on both sides, so the target does
// not improve and the change is rejected: that is the outcome checked.
//
// It runs the harness on the commit this checkout is at, so it needs a clean
// checkout of a commit: run it after committing.
//
// The agent's processes run as another operating system user (W4), named by
// FWA_EVALUATION_USER, which `sudo -n` must reach from the user running the
// test; CI makes one. Every process of that user is killed after each run, so
// it must be a user of its own, never the one running the test.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { configuredEvaluation, repoRoot } from '@fwa/host-node';
import type { Config, EvaluationPort } from '@fwa/runtime';
import { evaluationVerdictCodec } from '@fwa/self';
import { parseJson } from '@fwa/codec';
import { DEFAULT_EXAMPLE, call, exampleConfig, reply, say } from '../src/index.ts';
import { tempDirectory } from '../test/support.ts';
import { ASPECTS, BASE, REGRESSION, SOURCE, changed, claim, original, prepareTheChange, proposingWith, recordTheBug, resultSeq, reviewer, spawnReviewers, told, turn } from '../test/proposal-support.ts';

const user = process.env['FWA_EVALUATION_USER'];
if (user === undefined || user === '') throw new Error('FWA_EVALUATION_USER must name the operating system user the candidate runs as, other than this one, reachable through sudo -n (W4); CONTRIBUTING.md says how to make one');
const place = tempDirectory('evaluator-local');
// That user reaches its checkouts through this directory and the temporary one above it, which are made for this user alone.
for (const directory of [dirname(place), place]) chmodSync(directory, 0o755);
const work = join(place, 'evaluations');
const harnessConfig = join(place, 'evaluation-config.json');
// The evaluation's own configuration: the example's, with one run of each task so that the test is quick.
const evaluation = JSON.parse(exampleConfig(DEFAULT_EXAMPLE));
evaluation.evaluation.runs = 1;
writeFileSync(harnessConfig, JSON.stringify(evaluation));

const configText = exampleConfig({
  ...DEFAULT_EXAMPLE,
  selfImprovement: 'propose',
  evaluator: { kind: 'Local', harness: repoRoot, work, config: harnessConfig, layers: ['Safety'], arms: ['baseline'], user },
});

function evaluatorOf(config: Config): EvaluationPort {
  const port = configuredEvaluation(config, { harness: { kind: 'Node', binary: process.execPath }, environment: process.env, now: () => Date.now() });
  if (port.kind === 'None') throw new Error('a propose configuration gave no evaluator');
  return port.value;
}

/**
 * Ends every harness the evaluator started for this test, with the processes it started. The evaluator starts the
 * harness in a process group of its own and does not wait for it, so a test that fails early would leave it running.
 * A harness is known by its `--heartbeat`, which is under this test's own directory.
 */
/** A process that ended while it was being looked at. */
const gone = (cause: unknown): boolean => cause instanceof Error && 'code' in cause && (cause.code === 'ENOENT' || cause.code === 'ESRCH');

/**
 * Lets this user remove what the candidate's user made here. The harness
 * closes each run's directory (its own) once the run ends, and the sessions
 * inside are the candidate's: neither user can empty the other's directories.
 * Each opens its own, in turns, until both can read everything; then this
 * user can remove the whole tree.
 */
function openToThisUser(): void {
  const self = ['find', place, '(', '-type', 'd', '!', '-readable', '-prune', ')', '-o', '-user', String(process.getuid?.() ?? ''), '-type', 'd', '-exec', 'chmod', 'a+rwx', '{}', '+'];
  const other = ['sudo', '-n', '-u', user ?? '', '--', 'find', place, '(', '-type', 'd', '!', '-readable', '-prune', ')', '-o', '-user', user ?? '', '-exec', 'chmod', 'a+rwX', '{}', '+'];
  for (let round = 0; round < 8; round++) {
    const opened = [self, other].map(([command = '', ...args]) => spawnSync(command, args, { encoding: 'utf8' }));
    // find says it could not read a directory: the other user has not opened it yet.
    if (opened.every((done) => done.status === 0 && done.stderr === '')) return;
  }
  throw new Error(`could not open ${user ?? ''}'s files under ${place} to this user`);
}

function endHarnesses(): void {
  if (!existsSync('/proc')) return;
  for (const name of readdirSync('/proc')) {
    if (!/^[0-9]+$/.test(name)) continue;
    let args: string[];
    try {
      args = readFileSync(join('/proc', name, 'cmdline'), 'utf8').split('\u0000');
    } catch (cause) {
      if (gone(cause)) continue;
      throw cause;
    }
    const heartbeat = args[args.indexOf('--heartbeat') + 1];
    if (!args.includes('--heartbeat') || heartbeat === undefined || !heartbeat.startsWith(`${work}/`)) continue;
    try {
      process.kill(-Number(name), 'SIGKILL');
    } catch (cause) {
      if (!gone(cause)) throw cause;
    }
  }
}

async function until<T>(what: string, timeoutMs: number, probe: () => T | undefined): Promise<T> {
  const started = Date.now();
  for (;;) {
    const found = probe();
    if (found !== undefined) return found;
    if (Date.now() - started > timeoutMs) throw new Error(`${what} did not happen within ${String(timeoutMs)} ms`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

test('the Local evaluator evaluates the pushed commit against its base with the protected harness, outside the sandbox (17.3, 18.3, X12)', { timeout: 600_000 }, async () => {
  const session = await proposingWith('evaluator-local', configText, (host) => host.fetch, evaluatorOf);
  try {
    const record = await recordTheBug(session);
    const { proposal, root } = await prepareTheChange(session, record, SOURCE);
    const ran = resultSeq(session, 'c6');
    for (const [index, aspect] of ASPECTS.entries()) session.scripts[`main.${String(index + 1)}` as 'main.1'].push(...reviewer(proposal, root, aspect, 'note'));
    await turn(session, 'Have it reviewed and submit it.', [
      reply(call('d1', 'proposal_tests', { proposal, results: [{ agent: 'main', seq: ran }] })),
      reply(call('d2', 'proposal_push', { proposal, message: 'Name the missing file in read_file errors' })),
      ...spawnReviewers(proposal),
      reply(call('d3', 'proposal_report', { proposal, report: { title: 'Name the missing file in read_file errors', claims: [claim(ran, 'regression case: 1 passed')] } })),
      reply(say('Reviewed.')),
    ]);
    const pushed = told(session).find((line) => line.includes('its evaluation is requested'));
    assert.ok(pushed !== undefined, told(session).join('\n---\n'));
    const commit = /commit ([0-9a-f]{40})/.exec(pushed)?.[1] ?? '';

    // What the evaluator read from the host: the commit, the comparison with its base, and the two files.
    const requests = session.host.state().requests.map((request) => `${request.method} ${request.path.replace(/[0-9a-f]{40}/g, '<id>')}`);
    assert.deepEqual(requests.slice(-4), [`GET ${BASE}/git/commits/<id>`, `GET ${BASE}/compare/<id>...<id>`, `GET ${BASE}/git/blobs/<id>`, `GET ${BASE}/git/blobs/<id>`]);

    const [directory] = readdirSync(work).filter((name) => name.startsWith(`${commit}-on-`));
    assert.ok(directory !== undefined, readdirSync(work).join(', '));
    const base = directory.slice(`${commit}-on-`.length);
    const evaluationDir = join(work, directory);
    const verdictFile = join(evaluationDir, 'verdict.json');
    await until('the harness writing its verdict', 540_000, () => (existsSync(verdictFile) ? true : undefined));

    const verdict = parseJson(evaluationVerdictCodec, readFileSync(verdictFile, 'utf8'));
    assert.ok(verdict.ok);
    const log = readFileSync(join(evaluationDir, 'harness.log'), 'utf8');
    assert.equal(verdict.value.kind, 'Rejected', log);
    if (verdict.value.kind !== 'Rejected') return;
    assert.equal(verdict.value.before.commit, base);
    assert.equal(verdict.value.after.commit, commit);
    // On a quiet machine every scripted run is solved on both sides, and the target is the only reason. On a busy one a run can
    // fail by its time limit: the change is rejected all the same, for that reason too.
    assert.ok(verdict.value.reasons.some((reason) => reason.startsWith('the target did not improve beyond its threshold (SolveRate on the dev tasks: ')), verdict.value.reasons.join('\n'));

    // The unchanged agent came from this repository's history; the candidate is it with the pushed files.
    const run = join(evaluationDir, 'run-1');
    assert.equal(readFileSync(join(run, 'base', SOURCE), 'utf8'), original);
    assert.equal(readFileSync(join(run, 'candidate', SOURCE), 'utf8'), changed);
    assert.equal(readFileSync(join(run, 'candidate', `packages/agent/tools/test/regressions/${record}.test.ts`), 'utf8'), REGRESSION);
    assert.equal(existsSync(join(run, 'base', `packages/agent/tools/test/regressions/${record}.test.ts`)), false);
    // Each side has its own result log, naming its own commit and the harness that ran it, where the user the agent's
    // processes run as cannot read why a held-out run failed (X12).
    assert.equal(statSync(join(run, 'results')).mode & 0o777, 0o700);
    for (const [side, named] of [['base', base], ['candidate', commit]] as const) {
      const lines = readFileSync(join(run, 'results', `results-${side}.jsonl`), 'utf8').trim().split('\n');
      assert.equal(lines.length, 4);
      for (const line of lines) assert.match(line, new RegExp(`"commit":"${named}"`));
    }

    // The session reads the verdict, and the proposal ends without a pull request.
    await turn(session, 'Submit it.', [reply(call('e1', 'proposal_submit', { proposal })), reply(say('Done.'))]);
    assert.match(told(session).at(-1) ?? '', new RegExp(`^Error: proposal ${proposal.replace('.', '\\.')} is ended and its change discarded: the acceptance rule did not pass \\(17\\.3\\): the target did not improve`));
    assert.deepEqual(session.host.state().pullRequests, []);
  } finally {
    await session.opened.workspace.terminate();
    endHarnesses();
    openToThisUser();
  }
});
