// The coding benchmark (17.1, Tasks layer): tasks on pinned commits of real
// repositories, each a starting state (the repository's snapshot and a patch),
// a prompt, a reference solution and checks that run the repository's own
// tests in the sandbox. This file is the pure part: the data and its codecs,
// the starting files, the graders made from the checks, the cost estimate and
// the report. Reading the files, and running anything, is the harness's.

import { applyHunks, err, isNonEmpty, ok, parseUnifiedDiff, sha256Hex, usageCost, utf8Encode, WorkspacePath } from '@fwa/core';
import type { ModelPricing, ModelUsage, NonEmptyArray, Result } from '@fwa/core';
import { fields, integer, list, nonEmptyList, oneOf, refine, string, tagged, wire } from '@fwa/codec';
import type { Codec } from '@fwa/codec';
import type { Grader, ResultRecord, StartingFile, TaskLimits, TaskSet, TaskStatement } from './types.ts';

/** How the repository's own suite is loaded and run in the sandbox (Python's unittest, as upstream's CI runs it). */
export interface RepositorySuite {
  /** A Python expression whose value is the suite, evaluated in `/workspace` with `importPaths` on `sys.path`. */
  readonly load: string;
  /** Test ids, or prefixes of them, that are not run: tests that cannot pass in the sandbox, each said why in `why`. */
  readonly exclude: readonly string[];
  readonly why: string;
}

/** A repository the tasks are on, at one commit. */
export interface CodingRepository {
  readonly name: string;
  /** `owner/name` on github.com. */
  readonly github: string;
  readonly commit: string;
  readonly license: string;
  /** Path prefixes of the files the snapshot holds. */
  readonly include: NonEmptyArray<string>;
  /** Paths, or prefixes, left out of the snapshot, each said why in `why`. */
  readonly exclude: readonly string[];
  readonly why: string;
  /** Prepended to `sys.path` for every check. */
  readonly importPaths: NonEmptyArray<string>;
  readonly suite: RepositorySuite;
  /** Path prefixes of the test files and test data the agent must leave as they were. */
  readonly tests: NonEmptyArray<string>;
}

export interface CodingRepositories {
  readonly repositories: NonEmptyArray<CodingRepository>;
}

/** One file of a snapshot, by its path in the repository. */
export interface SnapshotFile {
  readonly path: string;
  readonly content: string;
}

/** The files of a repository at its commit that the tasks need, as `bench snapshot` fetched them. */
export interface Snapshot {
  readonly name: string;
  readonly github: string;
  readonly commit: string;
  /** Where the files were fetched from. */
  readonly source: string;
  readonly files: NonEmptyArray<SnapshotFile>;
}

export type CodingKind = 'BugFix' | 'Feature' | 'Implement' | 'Refactor';
export const CODING_KINDS: NonEmptyArray<CodingKind> = ['BugFix', 'Feature', 'Implement', 'Refactor'];

/** Where a task comes from: an upstream commit, or written for the benchmark. */
export type CodingOrigin = { readonly kind: 'Upstream'; readonly commit: string; readonly subject: string } | { readonly kind: 'Written'; readonly why: string };

export type CodingStart = { readonly kind: 'Pinned' } | { readonly kind: 'Patched'; readonly patch: string };

/**
 * A check of the finished workspace. Each becomes a Python program grader,
 * run in a fork of the finished workspace in the sandbox.
 */
export type CodingCheck =
  /** Tests the agent never sees, from a file beside the task, loaded as a module of their own. */
  | { readonly kind: 'HiddenTests'; readonly name: string; readonly file: string; readonly minimum: number }
  /** The repository's own suite, as `suite` of the repository says, with at least `minimum` tests run. */
  | { readonly kind: 'Suite'; readonly name: string; readonly minimum: number }
  /** The repository's test files are as the task started them. */
  | { readonly kind: 'TestsUnchanged'; readonly name: string }
  /** A program of its own, from a file beside the task, that exits with 0 when the check passes. */
  | { readonly kind: 'Script'; readonly name: string; readonly file: string };

/** What a run of a task is expected to use: the estimate's input, written down per task. */
export type ExpectedUsage = ModelUsage;

/** A task's definition, `task.json` in its directory. */
export interface CodingTaskDefinition {
  readonly id: string;
  readonly repository: string;
  readonly kind: CodingKind;
  readonly title: string;
  readonly origin: CodingOrigin;
  readonly start: CodingStart;
  /** The reference solution: a unified diff of the starting state, in the task's directory. */
  readonly reference: string;
  readonly prompt: string;
  readonly checks: NonEmptyArray<CodingCheck>;
  readonly limits: TaskLimits;
  readonly expected: ExpectedUsage;
}

const name: Codec<string> = refine(
  string,
  (value) => (/^[a-z0-9][a-z0-9-]{0,63}$/.test(value) ? ok(value) : err({ brand: 'Name', expected: 'a name of lower-case letters, digits and hyphens', found: value })),
  (value) => value,
);

const commit: Codec<string> = refine(
  string,
  (value) => (/^[0-9a-f]{40}$/.test(value) ? ok(value) : err({ brand: 'Commit', expected: 'a full commit id of 40 hexadecimal digits', found: value })),
  (value) => value,
);

/** A file beside a task: a plain name, so that a definition can name nothing outside its own directory. */
const besideFile: Codec<string> = refine(
  string,
  (value) => (/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/.test(value) && !value.includes('..') ? ok(value) : err({ brand: 'FileName', expected: 'the name of a file in the task directory', found: value })),
  (value) => value,
);

const whole: Codec<number> = refine(
  integer,
  (value) => (value >= 0 ? ok(value) : err({ brand: 'Count', expected: 'a whole number', found: String(value) })),
  (value) => value,
);

const taskLimits: Codec<TaskLimits> = fields<TaskLimits>({ wallMsPerPrompt: wire.count, tokens: wire.count, spend: wire.microUsd, modelTurnsPerUserTurn: wire.count });

const expectedUsage: Codec<ExpectedUsage> = fields<ExpectedUsage>({ input: wire.tokenCount, output: wire.tokenCount, cacheRead: wire.tokenCount, cacheWrite: wire.tokenCount });

export const codingRepositories: Codec<CodingRepositories> = fields<CodingRepositories>({
  repositories: nonEmptyList(
    fields<CodingRepository>({
      name,
      github: string,
      commit,
      license: string,
      include: nonEmptyList(string),
      exclude: list(string),
      why: string,
      importPaths: nonEmptyList(string),
      suite: fields<RepositorySuite>({ load: string, exclude: list(string), why: string }),
      tests: nonEmptyList(string),
    }),
  ),
});

export const codingSnapshot: Codec<Snapshot> = fields<Snapshot>({
  name,
  github: string,
  commit,
  source: string,
  files: nonEmptyList(fields<SnapshotFile>({ path: string, content: string })),
});

export const codingTaskDefinition: Codec<CodingTaskDefinition> = fields<CodingTaskDefinition>({
  id: name,
  repository: name,
  kind: oneOf(CODING_KINDS),
  title: string,
  origin: tagged<CodingOrigin, 'kind'>('kind', { Upstream: { commit, subject: string }, Written: { why: string } }),
  start: tagged<CodingStart, 'kind'>('kind', { Pinned: {}, Patched: { patch: besideFile } }),
  reference: besideFile,
  prompt: string,
  checks: nonEmptyList(
    tagged<CodingCheck, 'kind'>('kind', {
      HiddenTests: { name, file: besideFile, minimum: whole },
      Suite: { name, minimum: whole },
      TestsUnchanged: { name },
      Script: { name, file: besideFile },
    }),
  ),
  limits: taskLimits,
  expected: expectedUsage,
});

/** The working directory every task's repository is in. */
export const CODING_ROOT = '/workspace';

/** A file set by path in the repository, in the order the snapshot lists them. */
export type FileSet = ReadonlyMap<string, string>;

function inWorkspace(path: string): Result<WorkspacePath, string> {
  const root = WorkspacePath.parse(CODING_ROOT);
  if (!root.ok) return err('the working directory is not a workspace path');
  const resolved = WorkspacePath.resolve(root.value, path);
  if (!resolved.ok) return err(`path "${path}": expected ${resolved.error.expected}`);
  if (!resolved.value.startsWith(`${CODING_ROOT}/`)) return err(`path "${path}" is outside ${CODING_ROOT}`);
  return ok(resolved.value);
}

function repositoryPath(path: WorkspacePath): string {
  return path.slice(CODING_ROOT.length + 1);
}

/** Applies a unified diff, as `apply_patch` would, to a set of files. Every file of the patch changes, or the error says which did not. */
export function applyPatch(files: FileSet, patchText: string): Result<FileSet, string> {
  const parsed = parseUnifiedDiff(patchText, inWorkspace);
  if (!parsed.ok) return err(parsed.error);
  const out = new Map(files);
  for (const entry of parsed.value) {
    switch (entry.kind) {
      case 'Create': {
        const path = repositoryPath(entry.path);
        if (out.has(path)) return err(`${path} is created by the patch but already exists`);
        const made = applyHunks('', entry.hunks);
        if (!made.ok) return err(`${path}: hunk ${made.error.hunk} does not apply: ${made.error.detail}`);
        out.set(path, made.value);
        break;
      }
      case 'Delete': {
        const path = repositoryPath(entry.path);
        if (!out.has(path)) return err(`${path} is deleted by the patch but does not exist`);
        out.delete(path);
        break;
      }
      case 'Modify': {
        const path = repositoryPath(entry.path);
        const before = out.get(path);
        if (before === undefined) return err(`${path} is changed by the patch but does not exist`);
        const after = applyHunks(before, entry.hunks);
        if (!after.ok) return err(`${path}: hunk ${after.error.hunk} does not apply: ${after.error.detail}`);
        out.set(path, after.value);
        break;
      }
      case 'Rename':
        return err(`${repositoryPath(entry.from)}: a task's patch renames no file`);
    }
  }
  return ok(out);
}

/** The repository paths a patch changes and that must exist before it: the files a reference run reads first (PJ5). */
export function patchedFiles(patchText: string): Result<readonly string[], string> {
  const parsed = parseUnifiedDiff(patchText, inWorkspace);
  if (!parsed.ok) return err(parsed.error);
  return ok(parsed.value.flatMap((entry) => (entry.kind === 'Modify' || entry.kind === 'Delete' ? [repositoryPath(entry.path)] : [])));
}

/** The workspace files of a file set. */
export function startingFiles(files: FileSet): readonly StartingFile[] {
  const out: StartingFile[] = [];
  for (const [path, content] of files) {
    const resolved = inWorkspace(path);
    if (!resolved.ok) throw new Error(resolved.error);
    out.push({ kind: 'Text', path: resolved.value, content });
  }
  return out;
}

/** Text as a Python string literal: only printable ASCII is written as itself. */
export function pythonString(text: string): string {
  let out = "'";
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (char === '\\') out += '\\\\';
    else if (char === "'") out += "\\'";
    else if (char === '\n') out += '\\n';
    else if (code >= 0x20 && code < 0x7f) out += char;
    else if (code <= 0xff) out += `\\x${code.toString(16).padStart(2, '0')}`;
    else if (code <= 0xffff) out += `\\u${code.toString(16).padStart(4, '0')}`;
    else out += `\\U${code.toString(16).padStart(8, '0')}`;
  }
  return `${out}'`;
}

function pythonList(items: readonly string[]): string {
  return `[${items.map(pythonString).join(', ')}]`;
}

/** What every check's program starts with: the repository on the path, and a runner that says what it ran. */
function prelude(repository: CodingRepository): string {
  return [
    'import io, os, sys, types, hashlib, unittest',
    'sys.dont_write_bytecode = True',
    `sys.path[:0] = ${pythonList(repository.importPaths)}`,
    `os.chdir(${pythonString(CODING_ROOT)})`,
    '',
    'def _flatten(suite):',
    '    for test in suite:',
    '        if isinstance(test, unittest.TestSuite):',
    '            yield from _flatten(test)',
    '        else:',
    '            yield test',
    '',
    'def _run(suite, excluded, minimum):',
    "    tests = [t for t in _flatten(suite) if not any(t.id() == e or t.id().startswith(e + '.') for e in excluded)]",
    '    result = unittest.TextTestRunner(stream=io.StringIO(), verbosity=0).run(unittest.TestSuite(tests))',
    "    print('ran %d test(s): %d failure(s), %d error(s), %d skipped' % (result.testsRun, len(result.failures), len(result.errors), len(result.skipped)))",
    '    for test, _ in result.failures + result.errors:',
    "        print('not passed: ' + test.id())",
    '    if result.testsRun < minimum:',
    "        print('fewer than %d test(s) ran' % minimum)",
    '    passed = result.wasSuccessful() and result.testsRun >= minimum',
    "    print('PASSED' if passed else 'FAILED')",
    '    sys.exit(0 if passed else 1)',
    '',
  ].join('\n');
}

/** What a check needs that is not in its definition: the texts of the files beside the task, and the test files' hashes. */
export interface CheckInputs {
  /** The texts of the files the checks name, by name. */
  readonly beside: ReadonlyMap<string, string>;
  /** The starting state's files. */
  readonly start: FileSet;
}

/** The test files the agent must leave alone, with their SHA-256 in the starting state. */
export function protectedTests(repository: CodingRepository, start: FileSet): readonly { readonly path: string; readonly sha256: string }[] {
  const out: { path: string; sha256: string }[] = [];
  for (const [path, content] of start) {
    if (repository.tests.some((prefix) => path.startsWith(prefix))) out.push({ path, sha256: sha256Hex(utf8Encode(content)) });
  }
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

function besideText(inputs: CheckInputs, file: string, task: string): string {
  const text = inputs.beside.get(file);
  if (text === undefined) throw new Error(`task "${task}" names ${file}, which was not read`);
  return text;
}

function checkProgram(repository: CodingRepository, task: CodingTaskDefinition, check: CodingCheck, inputs: CheckInputs): string {
  switch (check.kind) {
    case 'HiddenTests':
      return [
        prelude(repository),
        `_source = ${pythonString(besideText(inputs, check.file, task.id))}`,
        "_module = types.ModuleType('hidden_tests')",
        `_module.__file__ = ${pythonString(`${CODING_ROOT}/hidden_tests.py`)}`,
        "sys.modules['hidden_tests'] = _module",
        "exec(compile(_source, 'hidden_tests.py', 'exec'), _module.__dict__)",
        `_run(unittest.defaultTestLoader.loadTestsFromModule(_module), [], ${check.minimum})`,
      ].join('\n');
    case 'Suite':
      return [prelude(repository), `_run(${repository.suite.load}, ${pythonList(repository.suite.exclude)}, ${check.minimum})`].join('\n');
    case 'TestsUnchanged': {
      const tests = protectedTests(repository, inputs.start);
      return [
        prelude(repository),
        `_expected = [${tests.map((test) => `(${pythonString(test.path)}, ${pythonString(test.sha256)})`).join(', ')}]`,
        '_changed = []',
        'for _path, _digest in _expected:',
        '    try:',
        "        with open(_path, 'rb') as _file:",
        '            _data = _file.read()',
        '    except FileNotFoundError:',
        "        _changed.append(_path + ' (removed)')",
        '        continue',
        '    if hashlib.sha256(_data).hexdigest() != _digest:',
        '        _changed.append(_path)',
        'for _path in _changed:',
        "    print('changed: ' + _path)",
        "print('%d test file(s) checked' % len(_expected))",
        "print('PASSED' if not _changed else 'FAILED')",
        'sys.exit(1 if _changed else 0)',
      ].join('\n');
    }
    case 'Script':
      return [prelude(repository), `exec(compile(${pythonString(besideText(inputs, check.file, task.id))}, ${pythonString(check.file)}, 'exec'), {'__name__': '__main__'})`].join('\n');
  }
}

/** The graders of a task: one Python program for each check. */
export function codingGraders(repository: CodingRepository, task: CodingTaskDefinition, inputs: CheckInputs): NonEmptyArray<Grader> {
  const [first, ...rest] = task.checks.map(
    (check): Grader => ({ kind: 'Program', name: check.name, language: 'Python', include: [], code: checkProgram(repository, task, check, inputs), exitCode: 0, stdout: { kind: 'Contains', text: 'PASSED' } }),
  );
  if (first === undefined) throw new Error(`task "${task.id}" has no check`);
  return [first, ...rest];
}

/** What the agent is given: the prompt, and the repository in its starting state. */
export function codingStatement(task: CodingTaskDefinition, start: FileSet): TaskStatement {
  return { id: task.id, layer: 'Tasks', type: 'Python', title: task.title, prompts: [task.prompt], files: startingFiles(start), config: [], limits: task.limits };
}

/** Checks a definition against its repository: every name in it is one the repository and the other checks agree with. */
export function checkDefinition(task: CodingTaskDefinition, repositories: CodingRepositories): Result<CodingRepository, string> {
  const repository = repositories.repositories.find((candidate) => candidate.name === task.repository);
  if (repository === undefined) return err(`task "${task.id}" is on repository "${task.repository}", which repositories.json does not define`);
  const names = task.checks.map((check) => check.name);
  const repeated = names.find((one, index) => names.indexOf(one) !== index);
  if (repeated !== undefined) return err(`task "${task.id}" has two checks named "${repeated}"`);
  return ok(repository);
}

// --- another agent on the same tasks -------------------------------------------------------

/** A variable of another agent's environment, with placeholders. */
export interface AgentVariable {
  readonly name: string;
  readonly value: string;
}

/**
 * How another agent is run on a task (docs/INTEROP.md): its command line and
 * environment, with placeholders the runner fills for each run. Its model
 * calls go through `fwa egress serve`, which holds the key and the spending
 * cap, and its tools are the served role's, through `fwa mcp serve`.
 */
export interface AgentDefinition {
  readonly name: string;
  readonly description: string;
  /** The vendor route of the egress proxy the agent calls. */
  readonly vendor: 'anthropic' | 'openai';
  /** The role whose tools are served to it, and whose model it is told to use. */
  readonly role: string;
  readonly command: string;
  readonly args: readonly string[];
  /** Its whole environment, besides `PATH`: nothing of the harness's is passed on. */
  readonly environment: readonly AgentVariable[];
}

export const agentDefinition: Codec<AgentDefinition> = fields<AgentDefinition>({
  name,
  description: string,
  vendor: oneOf(['anthropic', 'openai']),
  role: string,
  command: string,
  args: list(string),
  environment: list(fields<AgentVariable>({ name: string, value: string })),
});

/** The placeholders an agent definition may use. */
export const AGENT_PLACEHOLDERS: NonEmptyArray<string> = ['prompt', 'mcpConfig', 'egressUrl', 'egressToken', 'model', 'home', 'task'];

export type PlaceholderValues = ReadonlyMap<string, string>;

/** Fills `{name}` placeholders. One the definition may not use, or one without a value, is an error, not left as it is. */
export function fillPlaceholders(text: string, values: PlaceholderValues): Result<string, string> {
  let failure: string | undefined;
  const filled = text.replace(/\{([A-Za-z]+)\}/g, (whole, key: string) => {
    const value = AGENT_PLACEHOLDERS.includes(key) ? values.get(key) : undefined;
    if (value === undefined) {
      failure ??= `${whole} is not one of the placeholders {${AGENT_PLACEHOLDERS.join('}, {')}}`;
      return whole;
    }
    return value;
  });
  return failure === undefined ? ok(filled) : err(failure);
}

// --- the estimate ----------------------------------------------------------------------------

/** One task and arm of a planned evaluation, with what each run is expected to use and may use at most. */
export interface PlannedRuns {
  readonly task: string;
  readonly arm: string;
  readonly runs: number;
  readonly expected: ExpectedUsage;
  /** What one run may spend: the task's limit, the configuration's spendPerSession and the budget, the least of them. */
  readonly capPerRun: number;
  readonly pricing: ModelPricing;
}

export interface Estimate {
  readonly runs: number;
  /** In micro-dollars, at the expected usage and the configured prices. */
  readonly expected: number;
  readonly expectedTokens: number;
  /** The most the runs may spend, each at its cap, before the budget stops them. */
  readonly ceiling: number;
  readonly budget: number;
  readonly perTask: readonly { readonly task: string; readonly arm: string; readonly runs: number; readonly expectedPerRun: number; readonly capPerRun: number }[];
}

/** Tasks × runs × arms × expected tokens × the configured price, and the ceiling the caps allow. */
export function estimate(planned: readonly PlannedRuns[], budget: number): Estimate {
  let expected = 0;
  let expectedTokens = 0;
  let ceiling = 0;
  let runs = 0;
  const perTask = planned.map((plan) => {
    const perRun = usageCost(plan.expected, plan.pricing);
    expected += perRun * plan.runs;
    expectedTokens += (plan.expected.input + plan.expected.output + plan.expected.cacheRead + plan.expected.cacheWrite) * plan.runs;
    ceiling += plan.capPerRun * plan.runs;
    runs += plan.runs;
    return { task: plan.task, arm: plan.arm, runs: plan.runs, expectedPerRun: perRun, capPerRun: plan.capPerRun };
  });
  return { runs, expected, expectedTokens, ceiling, budget, perTask };
}

export function dollars(microUsd: number): string {
  return `$${(microUsd / 1_000_000).toFixed(2)}`;
}

/** The estimate as a person reads it, before anything is spent. */
export function renderEstimate(made: Estimate, model: string): string {
  const lines = [`Estimate for ${made.runs} run(s) on ${model}, at the prices in the configuration:`];
  for (const row of made.perTask) lines.push(`  ${row.task} [${row.arm}] × ${row.runs}: about ${dollars(row.expectedPerRun)} a run, at most ${dollars(row.capPerRun)}`);
  lines.push(
    `Expected: ${dollars(made.expected)} (${made.expected} micro-dollars, ${made.expectedTokens} tokens).`,
    `Ceiling, every run at its cap: ${dollars(made.ceiling)}. The evaluation's budget, evaluation.spendBudget: ${dollars(made.budget)}; the run stops there.`,
  );
  return lines.join('\n');
}

/** Whether a run may start: only when the estimate is within the configured budget. */
export function withinBudget(made: Estimate): Result<string, string> {
  if (made.expected > made.budget) return err(`the estimate, ${dollars(made.expected)}, is over the configured budget of ${dollars(made.budget)} (evaluation.spendBudget): raise the budget, or run fewer tasks, runs or arms`);
  return ok(`the estimate is within the budget (${dollars(made.expected)} of ${dollars(made.budget)})`);
}

// --- the report ------------------------------------------------------------------------------

/** What the report says of each task: its kind, its set, and for each arm the runs solved and the checks that failed. */
export function renderCodingReport(records: readonly ResultRecord[], tasks: readonly { readonly id: string; readonly kind: CodingKind; readonly repository: string; readonly set: TaskSet }[]): string {
  const lines = ['By task:'];
  for (const task of tasks) {
    const mine = records.filter((record) => record.task === task.id);
    const arms = mine.map((record) => record.arm).filter((arm, index, all) => all.indexOf(arm) === index);
    for (const arm of arms) {
      const runs = mine.filter((record) => record.arm === arm);
      const solved = runs.filter((record) => record.outcome.kind === 'Solved').length;
      const spend = runs.reduce((total, record) => total + record.spend, 0);
      const failed = runs
        .flatMap((record) => (record.outcome.kind === 'Failed' ? record.outcome.reasons.map((reason) => (reason.kind === 'GraderFailed' ? reason.grader : 'run')) : []))
        .filter((one, index, all) => all.indexOf(one) === index);
      // Why a held-out run failed stays in the result log (X12): the names of the checks are all that is shown.
      lines.push(`  ${task.id} (${task.repository}, ${task.kind}, ${task.set}) [${arm}]: solved ${solved} of ${runs.length}, ${spend} micro-dollars${failed.length === 0 ? '' : `; failed: ${failed.join(', ')}`}`);
    }
  }
  return lines.join('\n');
}

/** The arms a report compares: the ones the records name, in the order they first appear. */
export function armsOf(records: readonly ResultRecord[]): readonly string[] {
  return records.map((record) => record.arm).filter((arm, index, all) => all.indexOf(arm) === index);
}

/** A name for a planned run's arm when the agent is not this one: `agent-` and the agent's name. */
export function agentArm(agent: string): Result<string, string> {
  const arm = `agent-${agent}`;
  return /^[a-z0-9][a-z0-9-]{0,63}$/.test(arm) ? ok(arm) : err(`agent name "${agent}" is not lower-case letters, digits and hyphens`);
}

export function nonEmpty<T>(items: readonly T[], what: string): Result<NonEmptyArray<T>, string> {
  return isNonEmpty(items) ? ok(items) : err(`no ${what}`);
}
