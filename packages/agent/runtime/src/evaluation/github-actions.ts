// Evaluation evidence from the repository host's CI (17.2, 17.3, 18.3): the
// session starts the evaluation workflow on the default branch for the
// candidate commit and its base, finds the run by its title, and reads the
// verdict the run uploads. Every request goes through the egress proxy as the
// repository role; the credential is attached by the proxy and is not sent to
// the host the download is redirected to.
//
// What keeps the evaluation out of the agent's hands (X12): the workflow, the
// harness, the graders, the held-out tasks and the configuration are those of
// the default branch, which the agent cannot write (18.4); the inputs are the
// two commits and the configuration's own selection; the verdict is accepted
// only from a run of that workflow on that branch, started by a dispatch,
// whose title names every input it was started with (so a run for the same
// commits with another target or selection is not this one, W10), and only
// when the verdict names both commits too.

import { err, jsonPayload, none, ok, some, utf8Decode } from '@fwa/core';
import type { HttpMethod, Option, Result } from '@fwa/core';
import { fields, integer, list, optional, parseJson, string, boolean } from '@fwa/codec';
import type { Codec } from '@fwa/codec';
import { describeDenial } from '@fwa/egress';
import { extractZipEntry, readZipDirectory } from '@fwa/python/install';
import { evaluationVerdictCodec } from '@fwa/self';
import type { EvaluationOutcome, EvaluationSummary } from '@fwa/self';
import type { EvaluatorSettings, RepositorySettings } from '../config/config.ts';
import { among, hostError } from '../improve/codecs.ts';
import type { EvaluationCaller, EvaluationPort } from '../improve/evaluation.ts';
import { VERDICT_FILE } from '../improve/evaluation.ts';

export type GitHubActionsSettings = Extract<EvaluatorSettings, { readonly kind: 'GitHubActions' }>;

/** What the evaluation workflow is started with: its inputs in `evaluate.yml`, every one of them. */
export interface EvaluationInputs {
  readonly candidate: string;
  readonly base: string;
  readonly config: string;
  readonly set: string;
  readonly layer: string;
  readonly arm: string;
  readonly runs: string;
  readonly target: string;
}

/**
 * The title the workflow gives a run (`run-name` in `evaluate.yml`), naming
 * every input: how a run is found again after a kill, and told from a run of
 * the same commits with another target or selection (W10). The workflow fails
 * a run whose inputs hold white space, so a run that succeeds has a title no
 * other inputs give. A title the host shortens is never found, and the
 * evaluation fails once `runListedWithinMs` has passed.
 */
export function evaluationRunTitle(inputs: EvaluationInputs): string {
  return `evaluate ${inputs.candidate} against ${inputs.base} for ${inputs.target} with ${inputs.config} set ${inputs.set} layers ${inputs.layer} arms ${inputs.arm} runs ${inputs.runs}`;
}

/** The name of the artifact a run uploads its result log and verdict in. */
export function evaluationArtifactName(commit: string): string {
  return `evaluation-results-${commit}`;
}

/** The two commits, and when the evaluation was asked for, in milliseconds since the epoch. */
const TICKET = /^github-actions:([0-9a-f]{40}):([0-9a-f]{40}):(0|[1-9][0-9]{0,15})$/;
const COMMIT = /^[0-9a-f]{40}$/;
/** A verdict file is a few kilobytes; anything far larger is not one. */
const MAX_VERDICT_BYTES = 1_000_000;

interface Run {
  readonly id: number;
  readonly display_title: string;
  readonly head_branch: Option<string>;
  readonly event: string;
  readonly path: string;
  readonly status: Option<string>;
  readonly conclusion: Option<string>;
  readonly html_url: string;
}

const runCodec: Codec<Run> = among<Run>({
  id: integer,
  display_title: string,
  head_branch: optional(string),
  event: string,
  path: string,
  status: optional(string),
  conclusion: optional(string),
  html_url: string,
});
const runList = among<{ readonly workflow_runs: readonly Run[] }>({ workflow_runs: list(runCodec) });

interface Artifact {
  readonly id: number;
  readonly name: string;
  readonly expired: boolean;
}
const artifactList = among<{ readonly artifacts: readonly Artifact[] }>({ artifacts: list(among<Artifact>({ id: integer, name: string, expired: boolean })) });

interface Dispatch {
  readonly ref: string;
  readonly inputs: EvaluationInputs;
}
const dispatchBody: Codec<Dispatch> = fields<Dispatch>({
  ref: string,
  inputs: fields<EvaluationInputs>({ candidate: string, base: string, config: string, set: string, layer: string, arm: string, runs: string, target: string }),
});

interface Answer {
  readonly status: number;
  readonly bytes: Uint8Array;
}

/** Why a request gave no answer to use. `Transient`: asking later may work. `Lasting`: it will not, as configured. */
interface Trouble {
  readonly kind: 'Transient' | 'Lasting';
  readonly message: string;
}

export function githubActionsEvaluation(settings: GitHubActionsSettings, repository: RepositorySettings, now: () => number): EvaluationPort {
  const repo = `/repos/${repository.owner}/${repository.name}`;
  const workflow = `${repo}/actions/workflows/${settings.workflow}`;

  const send = async (method: HttpMethod, path: string, query: string, body: Option<string>, caller: EvaluationCaller): Promise<Result<Answer, Trouble>> => {
    const outcome = await caller.egress.request(
      {
        caller: { kind: 'Tool', effect: caller.effect },
        role: repository.role,
        method,
        url: { host: repository.host, path, query },
        headers: [
          { name: 'accept', value: 'application/vnd.github+json' },
          { name: 'x-github-api-version', value: '2022-11-28' },
          { name: 'user-agent', value: 'fun-with-agents' },
        ],
        body: body.kind === 'Some' ? { kind: 'Body', payload: jsonPayload(body.value) } : { kind: 'NoBody' },
      },
      caller.signal,
    );
    for (const record of outcome.records) caller.record(record);
    if (outcome.kind === 'Denied') return err({ kind: 'Lasting', message: describeDenial(outcome.denial) });
    if (outcome.kind === 'TransportFailed') return err({ kind: 'Transient', message: `the repository host could not be reached: ${outcome.detail}` });
    return ok({ status: outcome.response.status, bytes: outcome.response.body.bytes });
  };

  const text = (answer: Answer): string => {
    const decoded = utf8Decode(answer.bytes);
    return decoded.kind === 'Text' ? decoded.text : '';
  };

  /** What the host said went wrong. It is text from outside: reported, never acted on. */
  const refusal = (what: string, answer: Answer): string => {
    const parsed = parseJson(hostError, text(answer));
    return `the repository host refused to ${what}: status ${String(answer.status)}${parsed.ok ? `, "${parsed.value.message}"` : ''}`;
  };

  const expect = <T>(what: string, codec: Codec<T>, answer: Answer): Result<T, Trouble> => {
    // The host's own trouble, or its limit on requests, passes; any other refusal will be the same next time.
    const passing = answer.status >= 500 || answer.status === 429 || (answer.status === 403 && /rate limit/i.test(text(answer)));
    if (answer.status !== 200) return err({ kind: passing ? 'Transient' : 'Lasting', message: refusal(what, answer) });
    const parsed = parseJson(codec, text(answer));
    return parsed.ok ? ok(parsed.value) : err({ kind: 'Lasting', message: `the repository host's answer to "${what}" does not parse at ${parsed.error.path}: expected ${parsed.error.expected}, found ${parsed.error.found}` });
  };

  const inputs = (commit: string, base: string): EvaluationInputs => ({
    candidate: commit,
    base,
    config: settings.suite.config,
    // The acceptance rule needs both sets and the configured number of runs (17.3).
    set: 'all',
    layer: settings.suite.layers.join(','),
    arm: settings.suite.arms.kind === 'All' ? 'all' : settings.suite.arms.names.join(','),
    runs: 'configured',
    target: settings.suite.target,
  });

  /**
   * The newest run of the workflow, started by a dispatch on the default
   * branch, whose title names this commit and base and the configured
   * selection and target. Only the first page is read: an evaluation asked
   * for is among the latest hundred runs, and one that is not listed in time
   * has failed (`runListedWithinMs`).
   */
  const findRun = async (commit: string, base: string, caller: EvaluationCaller): Promise<Result<Option<Run>, Trouble>> => {
    const query = `event=workflow_dispatch&branch=${encodeURIComponent(repository.baseBranch)}&per_page=100`;
    const answer = await send('GET', `${workflow}/runs`, query, none, caller);
    if (!answer.ok) return answer;
    const parsed = expect('list the evaluation runs', runList, answer.value);
    if (!parsed.ok) return parsed;
    const title = evaluationRunTitle(inputs(commit, base));
    const found = parsed.value.workflow_runs.find(
      (run) =>
        run.display_title === title &&
        run.event === 'workflow_dispatch' &&
        run.path === `.github/workflows/${settings.workflow}` &&
        run.head_branch.kind === 'Some' &&
        run.head_branch.value === repository.baseBranch,
    );
    return ok(found === undefined ? none : some(found));
  };

  /** The verdict in the run's artifact, with each summary's reference made to point at the run. */
  const verdictOf = async (run: Run, commit: string, base: string, caller: EvaluationCaller): Promise<EvaluationOutcome> => {
    const failed = (message: string): EvaluationOutcome => ({ kind: 'Failed', message: `${message} (run ${run.html_url})` });
    const listed = await send('GET', `${repo}/actions/runs/${String(run.id)}/artifacts`, 'per_page=100', none, caller);
    if (!listed.ok) return listed.error.kind === 'Transient' ? { kind: 'Pending' } : failed(listed.error.message);
    const artifacts = expect('list the artifacts of the evaluation run', artifactList, listed.value);
    if (!artifacts.ok) return artifacts.error.kind === 'Transient' ? { kind: 'Pending' } : failed(artifacts.error.message);
    const name = evaluationArtifactName(commit);
    const artifact = artifacts.value.artifacts.find((candidate) => candidate.name === name);
    if (artifact === undefined) return failed(`the evaluation run has no artifact named ${name}`);
    if (artifact.expired) return failed(`the artifact ${name} of the evaluation run has expired`);
    // The host answers with a redirect to where the archive is kept; the proxy follows it as a request of its own (E3).
    const downloaded = await send('GET', `${repo}/actions/artifacts/${String(artifact.id)}/zip`, '', none, caller);
    if (!downloaded.ok) return downloaded.error.kind === 'Transient' ? { kind: 'Pending' } : failed(`the artifact ${name} could not be downloaded: ${downloaded.error.message}`);
    if (downloaded.value.status >= 500) return { kind: 'Pending' };
    if (downloaded.value.status !== 200) return failed(refusal(`download the artifact ${name}`, downloaded.value));
    const archive = downloaded.value.bytes;
    const directory = readZipDirectory(archive);
    if (!directory.ok) return failed(`the artifact ${name} is not a zip archive this reader takes: ${directory.error.kind}`);
    const entry = directory.value.find((candidate) => candidate.name === VERDICT_FILE && candidate.kind === 'File');
    if (entry === undefined) return failed(`the artifact ${name} holds no ${VERDICT_FILE}`);
    if (entry.size > MAX_VERDICT_BYTES) return failed(`${VERDICT_FILE} in the artifact ${name} is ${String(entry.size)} bytes, which is not a verdict`);
    const pieces: Uint8Array[] = [];
    const extracted = await extractZipEntry<never>(archive, entry, (piece) => {
      pieces.push(piece.slice());
      return ok(true);
    });
    if (!extracted.ok) return failed(`${VERDICT_FILE} in the artifact ${name} could not be read: ${extracted.error.kind}`);
    const whole = new Uint8Array(pieces.reduce((sum, piece) => sum + piece.length, 0));
    let at = 0;
    for (const piece of pieces) {
      whole.set(piece, at);
      at += piece.length;
    }
    const decoded = utf8Decode(whole);
    if (decoded.kind !== 'Text') return failed(`${VERDICT_FILE} in the artifact ${name} is not text`);
    const parsed = parseJson(evaluationVerdictCodec, decoded.text);
    if (!parsed.ok) return failed(`${VERDICT_FILE} does not parse at ${parsed.error.path}: expected ${parsed.error.expected}, found ${parsed.error.found}`);
    const verdict = parsed.value;
    if (verdict.kind === 'Failed') return { kind: 'Failed', message: `${verdict.message} (run ${run.html_url})` };
    if (verdict.before.commit !== base || verdict.after.commit !== commit) {
      return failed(`the verdict is of ${verdict.after.commit} against ${verdict.before.commit}, and ${commit} against ${base} was asked for`);
    }
    const pointed = (summary: EvaluationSummary): EvaluationSummary => ({ ...summary, reference: `${run.html_url}, artifact ${name}, ${summary.reference}` });
    return { ...verdict, before: pointed(verdict.before), after: pointed(verdict.after) };
  };

  return {
    request: async (input, caller) => {
      if (!COMMIT.test(input.commit) || !COMMIT.test(input.base)) return err('the commit and its base must be full commit ids');
      // The time is in the ticket so that a run that is never listed ends the evaluation after the configured bound.
      const ticket = `github-actions:${input.commit}:${input.base}:${String(now())}`;
      // Asked again after a kill: a run that is there already is this evaluation, and nothing new is started.
      const existing = await findRun(input.commit, input.base, caller);
      if (!existing.ok) return err(existing.error.message);
      if (existing.value.kind === 'Some') return ok(ticket);
      const body = dispatchBody.encode({ ref: repository.baseBranch, inputs: inputs(input.commit, input.base) });
      const answer = await send('POST', `${workflow}/dispatches`, '', some(body), caller);
      if (!answer.ok) return err(answer.error.message);
      // 204 is the documented answer; 200 is the answer when the host returns the run's details.
      if (answer.value.status !== 204 && answer.value.status !== 200) return err(refusal('start the evaluation workflow', answer.value));
      return ok(ticket);
    },
    read: async (ticket, caller) => {
      const named = TICKET.exec(ticket);
      const commit = named?.[1];
      const base = named?.[2];
      const asked = named?.[3];
      if (commit === undefined || base === undefined || asked === undefined) return { kind: 'Failed', message: `"${ticket}" is not a ticket of the GitHub Actions evaluator` };
      const found = await findRun(commit, base, caller);
      // A host that cannot be asked now is asked again later. One that refuses as configured ends the evaluation, loudly.
      if (!found.ok) return found.error.kind === 'Transient' ? { kind: 'Pending' } : { kind: 'Failed', message: found.error.message };
      if (found.value.kind === 'None') {
        // A run takes a moment to be listed after its dispatch; one that is not listed in time never will be.
        const waited = now() - Number(asked);
        if (waited <= settings.runListedWithinMs) return { kind: 'Pending' };
        return {
          kind: 'Failed',
          message: `no run of ${settings.workflow} for ${commit} against ${base} is listed among the latest 100 dispatch runs on ${repository.baseBranch}, ${String(Math.floor(waited / 1000))} seconds after the evaluation was asked for (selfImprovement.evaluator.runListedWithinMs is ${String(settings.runListedWithinMs)}): the workflow may be disabled, or the run is no longer among the latest`,
        };
      }
      const run = found.value.value;
      if (run.status.kind === 'None' || run.status.value !== 'completed') return { kind: 'Pending' };
      if (run.conclusion.kind === 'None' || run.conclusion.value !== 'success') {
        return { kind: 'Failed', message: `the evaluation run ended as ${run.conclusion.kind === 'Some' ? run.conclusion.value : 'nothing'} (run ${run.html_url})` };
      }
      return verdictOf(run, commit, base, caller);
    },
  };
}
