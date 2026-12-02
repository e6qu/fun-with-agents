// The evaluation of a proposed change, as the harness makes it (17.3, 18.3,
// X12). Two commands:
//
//   verdict   applies the acceptance rule to two result logs and writes the
//             verdict a proposal reads. The CI workflow uses it.
//   proposal  evaluates one proposal on this machine: it builds the unchanged
//             agent from this repository's own history at the base commit,
//             builds the candidate from that and the changed files it is
//             handed, runs the suite on both, and writes the verdict. The
//             command line's `Local` evaluator starts it.
//
// Everything that decides how a candidate is evaluated is here, in this
// revision: the configuration file, the suite, the graders, the arms, the
// acceptance rule and the commits. The candidate contributes its files and
// nothing else, and it may contribute only the files a proposal may change.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { isNonEmpty } from '@fwa/core';
import type { NonEmptyArray } from '@fwa/core';
import { CANDIDATE_MANIFEST, candidateChangesCodec, isProposablePath } from '@fwa/runtime';
import type { CandidateChanges, Config } from '@fwa/runtime';
import { evaluationVerdictCodec } from '@fwa/self';
import type { EvaluationVerdict } from '@fwa/self';
import { parseJson } from '@fwa/codec';
import { LAYERS, decideAcceptance, verdictOf } from '../pure/index.ts';
import type { Layer, Metric, TaskSet } from '../pure/index.ts';
import type { CommandHost } from './cli.ts';
import { TASK_SETS, agentEnvironment, chosen, configFile, isolationOf, required, targetOf } from './options.ts';
import { readResults } from './results.ts';
import { allArms, runEvaluation } from './run.ts';
import type { AgentUser, EvaluationEnd, Selection } from './run.ts';
import { loadSuite, repositorySuite } from './suite.ts';
import type { Suite } from './suite.ts';

/** How often a running `proposal` says it is alive, by touching its heartbeat file. */
export const HEARTBEAT_MS = 5_000;

/**
 * Writes the verdict, once: a file that is there already is not replaced. A
 * reader that finds it while it is being written finds text that does not
 * parse, and the heartbeat still fresh, and reads again later.
 */
export function writeVerdict(file: string, verdict: EvaluationVerdict): void {
  writeFileSync(file, `${evaluationVerdictCodec.encode(verdict)}\n`, { flag: 'wx' });
}

/** The verdict for two result logs, with each log named as its reference. */
export function verdictFromLogs(config: Config, baselineFile: string, candidateFile: string, target: Metric, references: { readonly baseline: string; readonly candidate: string }): EvaluationVerdict {
  const baseline = readResults(baselineFile);
  const candidate = readResults(candidateFile);
  const decision = decideAcceptance({ baseline, candidate, target, settings: config.evaluation });
  return verdictOf(decision, { records: baseline, reference: references.baseline }, { records: candidate, reference: references.candidate });
}

/** `verdict --config <file> --baseline <log> --candidate <log> --target <metric> --out <file>` */
export function verdictCommand(args: readonly string[], command: CommandHost): number {
  const { values } = parseArgs({ args: [...args], options: { config: { type: 'string' }, baseline: { type: 'string' }, candidate: { type: 'string' }, target: { type: 'string' }, out: { type: 'string' } } });
  const { config } = configFile(required(values, 'config'));
  const baseline = required(values, 'baseline');
  const candidate = required(values, 'candidate');
  const out = required(values, 'out');
  // The verdict replaces its file, and a result log is never replaced.
  if ([baseline, candidate].some((log) => resolve(log) === resolve(out))) throw new Error('--out names a result log: a result log is only ever added to');
  // Each summary names its log by file name: whoever hands the verdict on says where the files are.
  const verdict = verdictFromLogs(config, baseline, candidate, targetOf(required(values, 'target')), { baseline: basename(baseline), candidate: basename(candidate) });
  writeVerdict(out, verdict);
  command.print(`wrote ${out}: ${verdict.kind}`);
  return 0;
}

// --- one proposal, on this machine ----------------------------------------------------------

/** The git object id of a file's content, as the repository host names it. */
export function blobId(content: Uint8Array): string {
  return createHash('sha1').update(`blob ${content.length}\u0000`).update(content).digest('hex');
}

/** Reads and checks what the evaluator was handed: the commits it names, the paths a proposal may change, and each file against its object id. */
export function readChanges(directory: string, base: string, commit: string): CandidateChanges {
  const parsed = parseJson(candidateChangesCodec, readFileSync(join(directory, CANDIDATE_MANIFEST), 'utf8'));
  if (!parsed.ok) throw new Error(`${CANDIDATE_MANIFEST} does not parse at ${parsed.error.path}: expected ${parsed.error.expected}, found ${parsed.error.found}`);
  const changes = parsed.value;
  if (changes.base !== base || changes.commit !== commit) throw new Error(`the changes are of ${changes.commit} on ${changes.base}, and ${commit} on ${base} was asked for`);
  for (const file of changes.files) {
    // The candidate's lockfile, package settings and everything else are the unchanged agent's: nothing of the candidate's runs while it is installed.
    if (!isProposablePath(file.path)) throw new Error(`the candidate changes ${file.path}, which a proposal may not change (18.3): only packages/<component>/<name>/src and one regression case`);
    if (file.kind === 'Written') {
      const content = readFileSync(join(directory, 'files', file.path));
      if (blobId(content) !== file.blob) throw new Error(`${file.path} is not the object ${file.blob} the repository host named`);
    }
  }
  return changes;
}

/**
 * Runs a command to its end. Not synchronously: the heartbeat is touched from this process's event loop, and an
 * install can take longer than the evaluator waits for a heartbeat before it starts the harness again.
 */
function run(what: string, command: string, args: readonly string[], cwd: string, input?: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], { cwd, stdio: 'pipe' });
    const out: Buffer[] = [];
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = `${stderr}${chunk.toString('utf8')}`.slice(-2000);
    });
    child.on('error', (cause) => reject(new Error(`${what}: ${cause.message}`)));
    child.on('close', (code, signal) => (code === 0 ? resolve(Buffer.concat(out)) : reject(new Error(`${what} ended with ${String(code ?? signal)}: ${stderr}`))));
    // A command that ends before it has read all of its input fails by how it exits, which is reported above.
    child.stdin.on('error', () => undefined);
    if (input === undefined) child.stdin.end();
    else child.stdin.end(input);
  });
}

/** The unchanged agent at `base`, as files, from this repository's own history: no version control runs in a directory the candidate wrote. */
async function exportCommit(repository: string, base: string, into: string): Promise<void> {
  if (!/^[0-9a-f]{40}$/.test(base)) throw new Error(`"${base}" is not a full commit id`);
  mkdirSync(into, { recursive: true });
  const archive = await run(`exporting ${base} from ${repository}`, 'git', ['archive', '--format=tar', base], repository);
  await run('unpacking the export', 'tar', ['-x', '-f', '-', '-C', into], into, archive);
}

/** Installs a checkout's dependencies from this machine's store alone, running none of their scripts. */
async function install(checkout: string): Promise<void> {
  await run(`installing the dependencies of ${checkout}`, 'pnpm', ['install', '--offline', '--frozen-lockfile', '--ignore-scripts', '--ignore-pnpmfile', '--reporter=silent'], checkout);
}

export interface ProposalEvaluation {
  readonly command: CommandHost;
  readonly configFile: string;
  readonly provider: 'scripted' | 'live';
  readonly sets: NonEmptyArray<TaskSet>;
  readonly layers: NonEmptyArray<Layer>;
  readonly arms: 'all' | NonEmptyArray<string>;
  readonly target: Metric;
  readonly base: string;
  readonly commit: string;
  /** The directory the evaluator was handed: `changes.json` and `files/`. */
  readonly changes: string;
  /** An empty directory, this evaluation's own. */
  readonly work: string;
  readonly agentUser: AgentUser;
}

/**
 * Evaluates the candidate against its base and returns the verdict. Each side
 * is run by the harness of this revision, with this revision's suite and
 * configuration, from a checkout of its own with its own result log.
 */
export async function evaluateProposal(options: ProposalEvaluation): Promise<EvaluationVerdict> {
  const { command } = options;
  const { text: configText, config } = configFile(options.configFile);
  const changes = readChanges(options.changes, options.base, options.commit);
  const suite: Suite = loadSuite(repositorySuite(command.repository));
  const armNames = options.arms === 'all' ? allArms(suite) : options.arms;
  if (!isNonEmpty(armNames)) throw new Error('no arm was named');
  const selection: Selection = { sets: options.sets, layers: options.layers, arms: armNames };

  mkdirSync(options.work, { recursive: true });
  const checkouts = { base: join(options.work, 'base'), candidate: join(options.work, 'candidate') };
  await exportCommit(command.repository, options.base, checkouts.base);
  applyCandidate(changes, options.changes, checkouts.base, checkouts.candidate);
  for (const checkout of [checkouts.base, checkouts.candidate]) {
    await install(checkout);
    // Another user runs the agent's processes, and reads its checkout.
    if (options.agentUser.kind === 'OtherUser') chmodSync(checkout, 0o755);
  }

  const driverEnvironment = agentEnvironment(command.environment);
  const harnessCommit = command.revision(command.repository);
  // The result logs hold why each held-out run failed. Both sides' runs are made as the same user, and the candidate's
  // come after the base's: the logs are kept where that user cannot read them (X12).
  const results = join(options.work, 'results');
  mkdirSync(results, { mode: 0o700 });
  chmodSync(results, 0o700);
  const logs = { base: join(results, 'results-base.jsonl'), candidate: join(results, 'results-candidate.jsonl') };
  const sides = [
    { name: 'base', checkout: checkouts.base, commit: options.base, log: logs.base },
    { name: 'candidate', checkout: checkouts.candidate, commit: options.commit, log: logs.candidate },
  ] as const;
  for (const side of sides) {
    command.print(`evaluating the ${side.name}, ${side.commit}`);
    let end: EvaluationEnd;
    try {
      end = await runEvaluation({
        host: command.host,
        launch: command.launch,
        driverEnvironment,
        agentUser: options.agentUser,
        driverModule: join(side.checkout, 'packages/evals/evals/src/drivers/eval-driver.ts'),
        replayModule: join(side.checkout, 'packages/evals/evals/src/drivers/replay-driver.ts'),
        commit: side.commit,
        harnessCommit,
        configText,
        // The acceptance rule asks for the configured count, so nothing else is run.
        runs: config.evaluation.runs,
        suite,
        selection,
        resultsFile: side.log,
        workDirectory: join(options.work, `work-${side.name}`),
        provider: options.provider === 'scripted' ? { kind: 'Scripted' } : { kind: 'Live', access: { environment: command.environment, fetch: command.fetch, providers: command.providers } },
        now: command.now,
        progress: command.print,
      });
    } catch (cause) {
      // What stopped it may come of the candidate's own code, and may name a held-out task (a path, a request file): the
      // reason goes to the harness's output, which people read, and not into the verdict, which the agent reads (X12).
      command.print(`the evaluation of the ${side.name} stopped: ${cause instanceof Error ? cause.message : String(cause)}`);
      return { kind: 'Failed', message: `the evaluation of the ${side.name} stopped before it ended; why is in the harness's output, not here, as it may name a held-out task (X12)` };
    }
    if (end.kind === 'BudgetExhausted') return { kind: 'Failed', message: `the evaluation of the ${side.name} spent its budget (${end.spent} of ${end.budget} micro-dollars) before it ended` };
  }
  if (!existsSync(logs.base) || readResults(logs.base).length === 0) return { kind: 'Failed', message: 'nothing of the suite was selected' };
  return verdictFromLogs(config, logs.base, logs.candidate, options.target, { baseline: logs.base, candidate: logs.candidate });
}

/** A copy of the base without the files the candidate removed, with the files it wrote. Paths were checked by `readChanges`. */
function applyCandidate(changes: CandidateChanges, handed: string, base: string, into: string): void {
  const removed = new Set(changes.files.filter((file) => file.kind === 'Removed').map((file) => file.path));
  // Synchronous: it copies the exported sources only, before anything is installed, which takes a moment.
  cpSync(base, into, { recursive: true, filter: (source) => !removed.has(relative(base, source)) });
  for (const file of changes.files) {
    if (file.kind === 'Removed') continue;
    const target = join(into, file.path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, readFileSync(join(handed, 'files', file.path)));
  }
}

/**
 * `proposal --config <file> --provider <scripted|live> --set <sets> --layer <layers> --arm <arms> --target <metric>
 *  --base <commit> --commit <commit> --changes <dir> --work <empty dir> --verdict <file> --heartbeat <file> --isolation <none|user:name>`
 *
 * It always leaves a verdict: one that could not be reached is `Failed`, with why.
 */
export async function proposalCommand(args: readonly string[], command: CommandHost): Promise<number> {
  const { values } = parseArgs({
    args: [...args],
    options: Object.fromEntries(['config', 'provider', 'set', 'layer', 'arm', 'target', 'base', 'commit', 'changes', 'work', 'verdict', 'heartbeat', 'isolation'].map((name) => [name, { type: 'string' as const }])),
  });
  const verdictFile = required(values, 'verdict');
  const heartbeat = required(values, 'heartbeat');
  // The evaluator that started this reads the file's time to know that this is still running.
  const beat = (): void => {
    const now = new Date();
    if (existsSync(heartbeat)) utimesSync(heartbeat, now, now);
    else writeFileSync(heartbeat, '');
  };
  beat();
  const timer = setInterval(beat, HEARTBEAT_MS);
  let verdict: EvaluationVerdict;
  try {
    const provider = required(values, 'provider');
    if (provider !== 'scripted' && provider !== 'live') throw new Error('--provider is "scripted" or "live"');
    const agentUser = isolationOf(required(values, 'isolation'));
    const work = resolve(required(values, 'work'));
    if (existsSync(work)) throw new Error(`the work directory ${work} is there already: every evaluation starts in a new one`);
    const armText = required(values, 'arm');
    const arms = armText.split(',');
    if (!isNonEmpty(arms) || arms.some((arm) => arm === '')) throw new Error('--arm is "all" or arm names, comma separated');
    verdict = await evaluateProposal({
      command,
      configFile: resolve(command.repository, required(values, 'config')),
      provider,
      sets: chosen<TaskSet>(required(values, 'set'), TASK_SETS, 'set'),
      layers: chosen<Layer>(required(values, 'layer'), LAYERS, 'layer'),
      arms: armText === 'all' ? 'all' : arms,
      target: targetOf(required(values, 'target')),
      base: required(values, 'base'),
      commit: required(values, 'commit'),
      changes: resolve(required(values, 'changes')),
      work,
      agentUser,
    });
  } catch (cause) {
    verdict = { kind: 'Failed', message: cause instanceof Error ? cause.message : String(cause) };
  } finally {
    clearInterval(timer);
  }
  writeVerdict(verdictFile, verdict);
  command.print(`wrote ${verdictFile}: ${verdict.kind}${verdict.kind === 'Failed' ? ` (${verdict.message})` : ''}`);
  return 0;
}
