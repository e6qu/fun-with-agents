// Evaluation evidence from this machine (17.3, 18.3): the harness of a trusted
// checkout evaluates the candidate in processes of its own. The session reads
// the files the candidate changed from the repository host, through the egress
// proxy, hands them to the harness in a directory of their own, starts the
// harness and later reads the verdict it leaves. It never waits for it.
//
// What keeps the evaluation out of the agent's hands (X12):
// - The agent's sandbox has no path to this machine's files or processes: the
//   checkout, the work directory and the harness's processes are outside it.
// - The harness, the suite, the graders, the configuration (with its budget
//   and thresholds) and the base commit's files come from the trusted checkout
//   the configuration names, which the agent cannot write (X9).
// - The candidate is the commit on the repository host, file by file, each
//   checked by the harness against its object id, and it may differ from its
//   base only where a proposal may (18.3). Its lockfile and package settings
//   are therefore the base's, and installing it runs nothing of the agent's.
// - The verdict is written by the harness; this module only reads it.
// - The agent's processes run as another user, as the CI workflow does: the
//   configuration refuses the session's own (W4), whose processes could read
//   this session's environment, and the repository's credential in it.
// What it does not give: that user is the operator's to make. One that can
// read the operator's files, or reach the network, still can during the
// evaluation; CI's workflow closes both.

import { spawn } from 'node:child_process';
import { appendFileSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Buffer } from 'node:buffer';
import { err, none, ok, utf8Decode } from '@fwa/core';
import type { HttpMethod, Option, Result } from '@fwa/core';
import { list, optional, parseJson, string } from '@fwa/codec';
import type { Codec } from '@fwa/codec';
import { describeDenial } from '@fwa/egress';
import { CANDIDATE_MANIFEST, VERDICT_FILE, among, candidateChangesCodec, hostError, isProposablePath } from '@fwa/runtime';
import type { CandidateFile, EvaluationCaller, EvaluationPort, EvaluatorSettings, RepositorySettings } from '@fwa/runtime';
import { evaluationVerdictCodec } from '@fwa/self';
import type { EvaluationOutcome } from '@fwa/self';

export type LocalSettings = Extract<EvaluatorSettings, { readonly kind: 'Local' }>;

/**
 * How this entry point can start the harness, which is a Node program. The
 * entry point says so; nothing here asks which runtime it is on.
 */
export type HarnessLauncher = { readonly kind: 'Node'; readonly binary: string } | { readonly kind: 'Unavailable'; readonly why: string };

/** A harness that has not touched its heartbeat for this long has stopped. */
export const STALE_MS = 60_000;
/** How many times a stopped harness is started again before the evaluation is given up as failed. */
export const MAX_ATTEMPTS = 3;
/** GitHub's comparison lists at most this many files; a candidate with as many may have more. */
const MAX_FILES = 300;

const COMMIT = /^[0-9a-f]{40}$/;
const TICKET = /^local:([0-9a-f]{40}):([0-9a-f]{40})$/;

const commitAnswer = among<{ readonly sha: string; readonly parents: readonly { readonly sha: string }[] }>({ sha: string, parents: list(among<{ readonly sha: string }>({ sha: string })) });

interface ComparedFile {
  readonly filename: string;
  readonly status: string;
  readonly sha: Option<string>;
  readonly previous_filename: Option<string>;
}
const comparison = among<{ readonly files: readonly ComparedFile[] }>({
  files: list(among<ComparedFile>({ filename: string, status: string, sha: optional(string), previous_filename: optional(string) })),
});
const blobAnswer = among<{ readonly content: string; readonly encoding: string }>({ content: string, encoding: string });

interface Places {
  readonly directory: string;
  readonly changes: string;
  readonly verdict: string;
  readonly heartbeat: string;
  readonly attempts: string;
  readonly log: string;
}

export interface LocalEvaluationOptions {
  readonly settings: LocalSettings;
  readonly repository: RepositorySettings;
  readonly harness: HarnessLauncher;
  /** The harness's environment. A live evaluation reads the vendor's key from it, as the harness's configuration names. */
  readonly environment: { readonly [name: string]: string | undefined };
  readonly now: () => number;
}

export function localEvaluation(options: LocalEvaluationOptions): EvaluationPort {
  const { settings, repository } = options;
  const repo = `/repos/${repository.owner}/${repository.name}`;
  const places = (commit: string, base: string): Places => {
    const directory = join(settings.work, `${commit}-on-${base}`);
    return {
      directory,
      changes: join(directory, 'changes'),
      verdict: join(directory, VERDICT_FILE),
      heartbeat: join(directory, 'heartbeat'),
      attempts: join(directory, 'attempts'),
      log: join(directory, 'harness.log'),
    };
  };

  const get = async <T>(what: string, path: string, codec: Codec<T>, caller: EvaluationCaller): Promise<Result<T, string>> => {
    const method: HttpMethod = 'GET';
    const outcome = await caller.egress.request(
      {
        caller: { kind: 'Tool', effect: caller.effect },
        role: repository.role,
        method,
        url: { host: repository.host, path, query: '' },
        headers: [
          { name: 'accept', value: 'application/vnd.github+json' },
          { name: 'x-github-api-version', value: '2022-11-28' },
          { name: 'user-agent', value: 'fun-with-agents' },
        ],
        body: { kind: 'NoBody' },
      },
      caller.signal,
    );
    for (const record of outcome.records) caller.record(record);
    if (outcome.kind === 'Denied') return err(describeDenial(outcome.denial));
    if (outcome.kind === 'TransportFailed') return err(`the repository host could not be reached: ${outcome.detail}`);
    const decoded = utf8Decode(outcome.response.body.bytes);
    const text = decoded.kind === 'Text' ? decoded.text : '';
    if (outcome.response.status !== 200) {
      const said = parseJson(hostError, text);
      return err(`the repository host refused to ${what}: status ${String(outcome.response.status)}${said.ok ? `, "${said.value.message}"` : ''}`);
    }
    const parsed = parseJson(codec, text);
    return parsed.ok ? ok(parsed.value) : err(`the repository host's answer to "${what}" does not parse at ${parsed.error.path}: expected ${parsed.error.expected}, found ${parsed.error.found}`);
  };

  /** Reads the files the candidate changed into `into`, with their manifest. */
  const fetchChanges = async (commit: string, base: string, into: string, caller: EvaluationCaller): Promise<Result<true, string>> => {
    const read = await get('read the candidate commit', `${repo}/git/commits/${commit}`, commitAnswer, caller);
    if (!read.ok) return read;
    const parents = read.value.parents.map((parent) => parent.sha);
    if (parents.length !== 1 || parents[0] !== base) return err(`the candidate ${commit} is not one commit on ${base}: its parents are ${parents.join(', ') || 'none'}`);
    const compared = await get('compare the candidate with its base', `${repo}/compare/${base}...${commit}`, comparison, caller);
    if (!compared.ok) return compared;
    if (compared.value.files.length >= MAX_FILES) return err(`the candidate changes ${String(compared.value.files.length)} files or more, more than the comparison lists`);
    const files: CandidateFile[] = [];
    for (const file of compared.value.files) {
      if (file.status === 'unchanged') continue;
      if (file.status === 'removed') {
        files.push({ kind: 'Removed', path: file.filename });
        continue;
      }
      if (file.status === 'renamed') {
        if (file.previous_filename.kind === 'None') return err(`${file.filename} is renamed from a file the host does not name`);
        files.push({ kind: 'Removed', path: file.previous_filename.value });
      }
      if (file.sha.kind === 'None') return err(`the host names no object for ${file.filename}`);
      files.push({ kind: 'Written', path: file.filename, blob: file.sha.value });
    }
    for (const file of files) {
      // The harness refuses these too; refusing them here sends nothing more for a change that cannot be evaluated.
      if (!isProposablePath(file.path)) return err(`the candidate changes ${file.path}, which a proposal may not change`);
      if (file.kind === 'Removed') continue;
      if (!COMMIT.test(file.blob)) return err(`"${file.blob}" is not an object id`);
      const blob = await get(`read ${file.path}`, `${repo}/git/blobs/${file.blob}`, blobAnswer, caller);
      if (!blob.ok) return blob;
      if (blob.value.encoding !== 'base64') return err(`the host sent ${file.path} as ${blob.value.encoding}, not base64`);
      const target = join(into, 'files', file.path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, Buffer.from(blob.value.content, 'base64'));
    }
    writeFileSync(join(into, CANDIDATE_MANIFEST), candidateChangesCodec.encode({ base, commit, files }));
    return ok(true);
  };

  const attempts = (place: Places): number => (existsSync(place.attempts) ? readFileSync(place.attempts, 'utf8').split('\n').filter((line) => line !== '').length : 0);

  const alive = (place: Places): boolean => existsSync(place.heartbeat) && statSync(place.heartbeat).mtimeMs > options.now() - STALE_MS;

  /** Starts the harness unless it is running or has ended; after `MAX_ATTEMPTS` starts without a verdict, says why not. */
  const ensureRunning = (place: Places, commit: string, base: string): Option<string> => {
    if (existsSync(place.verdict) || alive(place)) return none;
    const made = attempts(place);
    if (made >= MAX_ATTEMPTS) return { kind: 'Some', value: `the harness stopped ${String(made)} times without a verdict; its output is in ${place.log}` };
    if (options.harness.kind === 'Unavailable') return { kind: 'Some', value: options.harness.why };
    const attempt = made + 1;
    // Written before the start, so that a read in the next moment does not start a second one.
    const now = new Date(options.now());
    if (existsSync(place.heartbeat)) utimesSync(place.heartbeat, now, now);
    else writeFileSync(place.heartbeat, '');
    appendFileSync(place.attempts, `${String(attempt)}\n`);
    const { suite } = settings;
    const args = [
      '--no-warnings',
      join(settings.harness, 'packages/evals/evals/protected/harness/cli-node.ts'),
      'proposal',
      '--config',
      suite.config,
      '--provider',
      settings.provider === 'Scripted' ? 'scripted' : 'live',
      '--set',
      'all',
      '--layer',
      suite.layers.join(','),
      '--arm',
      suite.arms.kind === 'All' ? 'all' : suite.arms.names.join(','),
      '--target',
      suite.target,
      '--base',
      base,
      '--commit',
      commit,
      '--changes',
      place.changes,
      '--work',
      join(place.directory, `run-${String(attempt)}`),
      '--verdict',
      place.verdict,
      '--heartbeat',
      place.heartbeat,
      '--isolation',
      `user:${settings.isolation.name}`,
    ];
    const output = openSync(place.log, 'a');
    try {
      // Its own process group, not waited for: the session may end, or be killed, while the evaluation runs.
      const child = spawn(options.harness.binary, args, { cwd: settings.harness, detached: true, env: { ...options.environment }, stdio: ['ignore', output, output] });
      child.on('error', (cause) => appendFileSync(place.log, `the harness could not be started: ${cause.message}\n`));
      child.unref();
    } finally {
      closeSync(output);
    }
    return none;
  };

  return {
    request: async (input, caller) => {
      if (!COMMIT.test(input.commit) || !COMMIT.test(input.base)) return err('the commit and its base must be full commit ids');
      const place = places(input.commit, input.base);
      // Asked again after a kill: what was fetched is kept, and a harness that is running is left to run.
      if (!existsSync(join(place.changes, CANDIDATE_MANIFEST))) {
        mkdirSync(settings.work, { recursive: true });
        const staging = mkdtempSync(join(settings.work, `.fetching-${input.commit}-`));
        const fetched = await fetchChanges(input.commit, input.base, staging, caller);
        if (!fetched.ok) {
          rmSync(staging, { recursive: true, force: true });
          return fetched;
        }
        mkdirSync(place.directory, { recursive: true });
        // A complete set of changes appears at once, or not at all.
        if (existsSync(place.changes)) rmSync(staging, { recursive: true, force: true });
        else renameSync(staging, place.changes);
      }
      const refused = ensureRunning(place, input.commit, input.base);
      if (refused.kind === 'Some') return err(refused.value);
      return ok(`local:${input.commit}:${input.base}`);
    },
    read: async (ticket): Promise<EvaluationOutcome> => {
      const named = TICKET.exec(ticket);
      const commit = named?.[1];
      const base = named?.[2];
      if (commit === undefined || base === undefined) return { kind: 'Failed', message: `"${ticket}" is not a ticket of the local evaluator` };
      const place = places(commit, base);
      if (!existsSync(join(place.changes, CANDIDATE_MANIFEST))) return { kind: 'Failed', message: `no evaluation of ${commit} against ${base} was asked for in ${settings.work}` };
      if (existsSync(place.verdict)) {
        const parsed = parseJson(evaluationVerdictCodec, readFileSync(place.verdict, 'utf8'));
        if (parsed.ok) return parsed.value;
        // Being written: the harness is still at it.
        if (alive(place)) return { kind: 'Pending' };
        return { kind: 'Failed', message: `${place.verdict} does not parse at ${parsed.error.path}: expected ${parsed.error.expected}, found ${parsed.error.found}` };
      }
      // Crash-only: a harness that stopped without a verdict, with this machine or on its own, is started again.
      const refused = ensureRunning(place, commit, base);
      return refused.kind === 'Some' ? { kind: 'Failed', message: refused.value } : { kind: 'Pending' };
    },
  };
}
