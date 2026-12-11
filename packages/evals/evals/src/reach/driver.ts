// One repository, studied through the agent's own tools: a session is opened
// with the shipped example configuration, a program in place of the model
// calls the tools (git_fetch, install, npm_install, run_python, glob, run_tests) the way an
// agent would, and every call goes through policy, hooks, the egress proxy
// and the workspace realm. Only measuring is done from outside: reading the
// summary files the test programs write, and the realm's memory from /proc.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkspacePath, none, utf8Decode } from '@fwa/core';
import { MAIN_AGENT } from '@fwa/runtime';
import { hiddenPatterns, nodeHost, openNodeSession, readListed, scanDirectory, silentTelemetry } from '@fwa/host-node';
import type { NodeSession } from '@fwa/host-node';
import { normalizePackageName } from '@fwa/python/install';
import type { PyodideLock } from '@fwa/python/install';
import { DEFAULT_EXAMPLE, exampleConfig } from '../fixtures/config.ts';
import { sampleChildMemory } from './memory.ts';
import { PYTEST_OPTIONS, PYTEST_WITHOUT_ADDOPTS, REPOSITORY_DIRECTORY, STUDY_DIRECTORY, SUPPLIED_SITE, djangoProgram, pythonPathOf, pytestProgram } from './programs.ts';
import { missingModule, outcomeOf, summarise } from './pure/classify.ts';
import { parsePytestSummary, parseTestReport } from './pure/codecs.ts';
import { globToRegExp } from './pure/glob.ts';
import { parseUnittestOutput } from './pure/unittest.ts';
import type { BringIn, Counts, Failure, Install, Pass, Repository, RepositoryResult, Suite } from './pure/types.ts';
import { Steering } from './steering.ts';
import type { StepResult } from './steering.ts';
import { supplyWheels } from './supply.ts';

export interface StudyOptions {
  /** The study's own limit on the time one pass over a repository's tests may take. */
  readonly budgetMs: number;
  /** Whether to run the what-if pass with PyPI wheels supplied. */
  readonly whatIf: boolean;
  /** A host directory for clones and wheels. */
  readonly cache: string;
  readonly lock: PyodideLock;
  readonly log: (line: string) => void;
}

/**
 * The configuration: the shipped example, with egress to github.com for
 * git_fetch, and the agent's turn bounds and loop checks raised, since they
 * limit a model, not the sandbox. Process, git and import limits stay as
 * shipped: they are what the study measures.
 */
function studyConfig(): string {
  const config = JSON.parse(exampleConfig(DEFAULT_EXAMPLE));
  config.egress.rules.push({ id: 'github', roles: ['lead'], host: 'github.com', methods: ['GET', 'POST'], pathPrefix: '/' });
  const bounds = config.bounds;
  bounds.modelTurnsPerUserTurn = 100000;
  bounds.modelTurnsPerSession = 100000;
  bounds.wallMsPerUserTurn = 24 * 3600 * 1000;
  bounds.wallMsPerSession = 24 * 3600 * 1000;
  for (const check of ['identicalCall', 'cycle', 'noProgress', 'repeatedFailure', 'editReverting', 'repeatedSpawn']) config.loops[check] = { warn: 100000, stop: 100001 };
  return JSON.stringify(config);
}

const EMPTY: Counts = { files: 0, filesBroken: 0, filesUnrun: 0, passed: 0, failed: 0, errors: 0, skipped: 0, xfailed: 0, xpassed: 0 };

function add(a: Counts, b: Partial<Counts>): Counts {
  return {
    files: a.files + (b.files ?? 0),
    filesBroken: a.filesBroken + (b.filesBroken ?? 0),
    filesUnrun: a.filesUnrun + (b.filesUnrun ?? 0),
    passed: a.passed + (b.passed ?? 0),
    failed: a.failed + (b.failed ?? 0),
    errors: a.errors + (b.errors ?? 0),
    skipped: a.skipped + (b.skipped ?? 0),
    xfailed: a.xfailed + (b.xfailed ?? 0),
    xpassed: a.xpassed + (b.xpassed ?? 0),
  };
}

function firstLine(text: string): string {
  return (text.split('\n').find((line) => line.trim() !== '') ?? '').slice(0, 300);
}

/** The last line that is not blank: where Python puts the exception. */
function lastLine(text: string): string {
  const lines = text.split('\n').filter((line) => line.trim() !== '' && !/^(stdout|stderr):$/.test(line.trim()));
  return (lines[lines.length - 1] ?? '').trim().slice(0, 300);
}

/** Why a run ended early, if the sandbox ended it. */
function endedBy(step: StepResult): string | undefined {
  const line = firstLine(step.text);
  return /^the process was ended|^killed|exceeded its/.test(line) ? line : undefined;
}

function isIdle(opened: NodeSession): boolean {
  const phase = opened.session.stateOf(MAIN_AGENT).phase.kind;
  return phase === 'Idle' || phase === 'Stopped';
}

class Study {
  readonly #opened: NodeSession;
  readonly #steering: Steering;
  readonly #options: StudyOptions;
  readonly #repository: Repository;
  readonly #installed = new Set<string>();
  /** Distributions `install` could not install, with its reason. */
  readonly #unavailable = new Map<string, string>();
  /** What `install -e` said of the checkout, once it has been tried. */
  #checkout: { readonly line: string; readonly installed: boolean } | undefined;
  #runs = 0;

  constructor(opened: NodeSession, steering: Steering, options: StudyOptions, repository: Repository) {
    this.#opened = opened;
    this.#steering = steering;
    this.#options = options;
    this.#repository = repository;
  }

  log(line: string): void {
    this.#options.log(`${this.#repository.name}: ${line}`);
  }

  async call(tool: string, args: object): Promise<StepResult & { readonly ms: number }> {
    const started = Date.now();
    const result = await this.#steering.call(tool, args);
    return { ...result, ms: Date.now() - started };
  }

  /** A workspace file, read directly: the measuring side of the study. Undefined when there is none. */
  async read(path: string): Promise<string | undefined> {
    const parsed = WorkspacePath.parse(path.startsWith('/') ? path : `/workspace/${path}`);
    if (!parsed.ok) throw new Error(`not a workspace path: ${path}`);
    const layer = this.#opened.session.stateOf(MAIN_AGENT).layer;
    const reply = await this.#opened.workspace.fs({ kind: 'Read', layer, path: parsed.value, range: { kind: 'Whole' } });
    if (reply.kind !== 'ReadDone') return undefined;
    const decoded = utf8Decode(reply.content.bytes);
    if (decoded.kind !== 'Text') throw new Error(`${path} is not text`);
    return decoded.text;
  }

  /** The whole text of a tool result, also when it was offloaded to a file. */
  async whole(step: StepResult): Promise<string> {
    const offloaded = /\/\.agent\/offload\/[\w.-]+/.exec(step.text);
    if (offloaded === null) return step.text;
    const text = await this.read(offloaded[0]);
    if (text === undefined) throw new Error(`the offloaded result ${offloaded[0]} cannot be read`);
    return text;
  }

  /** Waits until the turn has ended. */
  async idle(): Promise<void> {
    const started = Date.now();
    while (!isIdle(this.#opened)) {
      if (Date.now() - started > 120000) throw new Error('the turn did not end within two minutes of the final answer');
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  /**
   * Imports files as a user imports a project: between turns, since the
   * session refuses an import while a turn runs. The turn is ended, the
   * files are imported, and a new turn starts.
   */
  async importDirectory(directory: string): Promise<{ readonly files: number } | { readonly error: string }> {
    await this.#steering.finish('Waiting for files to be imported.');
    await this.idle();
    const config = this.#opened.config;
    const scan = scanDirectory(directory, config.project.import, hiddenPatterns(config.project.protectedPaths));
    const imported = scan.ok ? await this.#opened.session.project.importFiles({ ...scan.value, source: scan.value.root, read: async (path) => readListed(scan.value.root, path) }) : scan;
    this.#opened.session.send('The files are imported. Continue.', 'Next');
    if (!imported.ok) return { error: imported.error };
    return { files: scan.ok ? scan.value.entries.length : 0 };
  }

  nextOutput(prefix: string): string {
    this.#runs += 1;
    return `${STUDY_DIRECTORY}/${prefix}-${this.#runs}.json`;
  }

  get runs(): number {
    return this.#runs;
  }

  // --- bringing the repository in --------------------------------------------------------------------

  async bringIn(): Promise<BringIn> {
    const repository = this.#repository;
    const fetched = await this.call('git_fetch', { remote: repository.remote, ref: { kind: 'Commit', id: repository.commit }, directory: REPOSITORY_DIRECTORY });
    if (fetched.status === 'Ok') {
      const files = /, (\d+) files\./.exec(fetched.text);
      if (files === null) throw new Error(`git_fetch said nothing of files: ${fetched.text}`);
      this.log(`git_fetch: ${files[1]} files in ${fetched.ms} ms`);
      return { kind: 'GitFetch', ms: fetched.ms, files: Number(files[1]) };
    }
    const gitFetch = firstLine(fetched.text);
    this.log(`git_fetch failed (${gitFetch}); importing a host clone as a user's project`);
    const started = Date.now();
    const parent = join(this.#options.cache, 'clones', repository.name.replace('/', '_'));
    const checkout = join(parent, REPOSITORY_DIRECTORY);
    if (!existsSync(join(checkout, '.git'))) {
      rmSync(parent, { recursive: true, force: true });
      mkdirSync(checkout, { recursive: true });
      const git = (...args: string[]): void => {
        execFileSync('git', ['-C', checkout, ...args], { stdio: 'ignore' });
      };
      git('init', '-q');
      git('fetch', '-q', '--depth', '1', repository.remote, repository.commit);
      git('checkout', '-q', 'FETCH_HEAD');
    }
    const imported = await this.importDirectory(parent);
    if ('error' in imported) return { kind: 'Failed', gitFetch, importing: imported.error };
    this.log(`imported ${imported.files} files`);
    return { kind: 'Imported', ms: Date.now() - started, files: imported.files, gitFetch };
  }

  // --- Python ------------------------------------------------------------------------------------------

  /**
   * Installs what `names` name that is not installed yet, from the lock file
   * or the package index, as an agent would: in one call, and when that
   * fails, one at a time, so that one that cannot be installed does not keep
   * out the rest. One with no pure-Python wheel, or no project of that name
   * on the index, is missing; any other refusal is a failure of the run.
   */
  async install(names: readonly string[]): Promise<{ readonly installed: readonly string[]; readonly missing: readonly string[]; readonly failures: readonly Failure[]; readonly ms: number }> {
    const wanted = [...new Set(names.map(normalizePackageName))].filter((name) => !this.#installed.has(name));
    const missing = wanted.filter((name) => this.#unavailable.has(name));
    const fresh = wanted.filter((name) => !this.#unavailable.has(name));
    if (fresh.length === 0) return { installed: [], missing, failures: [], ms: 0 };
    const together = await this.call('install', { packages: fresh });
    if (together.status === 'Ok') {
      for (const name of fresh) this.#installed.add(name);
      this.log(`install ${fresh.join(' ')}: ${together.ms} ms`);
      return { installed: fresh, missing, failures: [], ms: together.ms };
    }
    this.log(`install ${fresh.join(' ')} failed (${firstLine(together.text)})${fresh.length > 1 ? '; installing one at a time' : ''}`);
    let ms = together.ms;
    const installed: string[] = [];
    const failures: Failure[] = [];
    for (const name of fresh) {
      const step = fresh.length === 1 ? together : await this.call('install', { packages: [name] });
      if (fresh.length > 1) ms += step.ms;
      if (step.status === 'Ok') {
        this.#installed.add(name);
        installed.push(name);
        continue;
      }
      const reason = firstLine(step.text);
      this.#unavailable.set(name, reason);
      missing.push(name);
      if (fresh.length > 1) this.log(`install ${name}: ${reason}`);
      if (!/has no pure-Python wheel on the package index|the package index has no project called/.test(reason)) failures.push({ scope: 'Run', where: `install ${name}`, message: reason });
    }
    return { installed, missing, failures, ms };
  }

  /**
   * Installs the checkout as editable, as an agent would with `pip install
   * -e .`: with its dependencies, and when one of those cannot be installed,
   * without them. Returns what `install` said of the checkout.
   */
  async installCheckout(): Promise<{ readonly line: string; readonly installed: boolean; readonly ms: number }> {
    if (this.#checkout !== undefined) return { ...this.#checkout, ms: 0 };
    const own = (text: string): string => text.split('\n').find((line) => line.includes('as editable from')) ?? firstLine(text);
    const first = await this.call('install', { editable: [REPOSITORY_DIRECTORY] });
    let ms = first.ms;
    let step = first;
    if (first.status !== 'Ok' && !/has no pyproject\.toml|no \[project\] table/.test(first.text)) {
      this.log(`install -e ${REPOSITORY_DIRECTORY} failed (${firstLine(first.text)}); again without its dependencies`);
      step = await this.call('install', { editable: [REPOSITORY_DIRECTORY], no_deps: true });
      ms += step.ms;
    }
    this.#checkout = { line: step.status === 'Ok' ? own(step.text) : firstLine(step.text), installed: step.status === 'Ok' };
    this.log(`install -e ${REPOSITORY_DIRECTORY}: ${this.#checkout.line}`);
    return { ...this.#checkout, ms };
  }

  /** Test files under `paths`, found with the glob tool, relative to the checkout. */
  async pythonTestFiles(paths: readonly string[]): Promise<readonly string[]> {
    const files: string[] = [];
    for (const path of paths) {
      if (path.endsWith('.py')) {
        files.push(path);
        continue;
      }
      const step = await this.call('glob', { pattern: '**/*.py', base: `${REPOSITORY_DIRECTORY}/${path}` });
      for (const line of (await this.whole(step)).split('\n')) {
        const prefix = `/workspace/${REPOSITORY_DIRECTORY}/`;
        if (!line.startsWith(prefix)) continue;
        const relative = line.slice(prefix.length);
        if (/(^|\/)(test_[^/]*|[^/]*_test|tests_[^/]*|test)\.py$/.test(relative)) files.push(relative);
      }
    }
    return files;
  }

  /**
   * Runs pytest over the suite until every file has run or the budget is
   * spent. A run the time limit ends leaves a summary of what finished; the
   * next run takes the files that had not started. A run that makes no
   * progress is retried on fewer files; a single file that makes none is
   * recorded as not run, with the sandbox's reason.
   */
  async pytestPass(suite: Extract<Suite, { kind: 'Pytest' }>, supplied: boolean): Promise<{ counts: Counts; failures: Failure[]; ms: number; runs: number }> {
    const pythonPath = pythonPathOf(suite.pythonPath, supplied);
    let counts = EMPTY;
    const failures: Failure[] = [];
    const files = new Set<string>();
    let pending: string[] = [...suite.paths];
    let expanded = false;
    let chunk = Number.POSITIVE_INFINITY;
    let options: readonly string[] = PYTEST_OPTIONS;
    let ms = 0;
    let runs = 0;
    const unrun = (file: string, message: string): void => {
      files.add(file);
      counts = add(counts, { filesUnrun: 1 });
      failures.push({ scope: 'File', where: file, message });
    };
    while (pending.length > 0) {
      if (ms > this.#options.budgetMs) {
        for (const file of pending) unrun(file, `not run: the study budget of ${Math.round(this.#options.budgetMs / 60000)} minutes for one pass ran out`);
        break;
      }
      const targets = pending.slice(0, chunk);
      const output = this.nextOutput('pytest');
      const step = await this.call('run_python', { code: pytestProgram(pythonPath, targets, options, output) });
      ms += step.ms;
      runs += 1;
      const text = await this.whole(step);
      const ended = endedBy(step);
      const raw = await this.read(output);
      const started = raw !== undefined && !raw.includes('"done": []') ? true : raw !== undefined && /"broken": \[\{/.test(raw);
      const refused = /unrecognized arguments|required plugins|Unknown config option: [\w.-]+|no such option/i.exec(text);
      if (options === PYTEST_OPTIONS && refused !== null && !started && ended === undefined) {
        const line = firstLine(text.slice(refused.index));
        this.log(`pytest refused the repository's options (${line}); running without its addopts`);
        failures.push({ scope: 'Run', where: 'pytest options', message: line });
        options = [...PYTEST_OPTIONS, ...PYTEST_WITHOUT_ADDOPTS];
        continue;
      }
      if (ended === undefined && (raw === undefined || (text.includes('INTERNALERROR') && !started))) {
        // pytest stopped before it ran a test: it could not read the configuration or load a plugin.
        const internal = text.split('\n').filter((line) => line.startsWith('INTERNALERROR>'));
        const reason = internal.length > 0 ? (internal[internal.length - 1] ?? '').replace('INTERNALERROR>', '').trim().slice(0, 300) : lastLine(text);
        this.log(`pytest did not start: ${reason}`);
        failures.push({ scope: 'Run', where: 'pytest', message: reason });
        for (const target of pending) unrun(target, `not run: pytest did not start (${reason})`);
        break;
      }
      let progress = 0;
      let rest: string[] = [];
      if (raw !== undefined) {
        const summary = parsePytestSummary(raw);
        if (!summary.ok) throw new Error(summary.error);
        const value = summary.value;
        counts = add(counts, { passed: value.passed, failed: value.failed, errors: value.errors, skipped: value.skipped, xfailed: value.xfailed, xpassed: value.xpassed });
        for (const problem of value.failures) failures.push({ scope: 'Test', where: problem.where, message: problem.message });
        for (const problem of value.broken) {
          files.add(problem.where);
          counts = add(counts, { filesBroken: 1 });
          failures.push({ scope: 'File', where: problem.where, message: problem.message });
          progress += 1;
        }
        const done = new Map(value.done.map((entry) => [entry.file, entry.count]));
        const currentFile = value.current.split('::')[0] ?? '';
        for (const item of value.items) {
          files.add(item.file);
          const finished = done.get(item.file) ?? 0;
          if (finished === item.count) progress += 1;
          else if (finished === 0 && item.file !== currentFile) rest.push(item.file);
          else unrun(item.file, `${ended ?? 'interrupted'} (in ${value.current})`);
        }
        if (value.interrupted && ended === undefined) throw new Error(`pytest was interrupted, but not by the sandbox: ${firstLine(text)}`);
        if (value.items.length === 0 && value.broken.length === 0 && !value.interrupted && ended === undefined) {
          // Nothing to collect here: an empty directory or a file without tests.
          progress = targets.length;
        }
      }
      if (progress > 0) {
        this.log(`pytest run ${runs}: ${progress} files finished in ${step.ms} ms${ended === undefined ? '' : `; ${ended}`}`);
        pending = [...rest, ...pending.slice(targets.length)];
        continue;
      }
      // No file finished: the run was ended before its first file was done.
      const reason = ended ?? lastLine(text);
      this.log(`pytest run ${runs} made no progress (${reason}) on ${targets.length} targets`);
      if (!expanded && targets.some((target) => !target.endsWith('.py'))) {
        expanded = true;
        const listed = await this.pythonTestFiles(targets);
        pending = [...listed, ...pending.slice(targets.length)];
        chunk = Math.max(1, Math.ceil(listed.length / 4));
      } else if (targets.length === 1) {
        unrun(targets[0] ?? '', reason);
        pending = pending.slice(1);
        chunk = Number.POSITIVE_INFINITY;
      } else {
        chunk = Math.max(1, Math.floor(targets.length / 4));
      }
    }
    return { counts: { ...counts, files: files.size }, failures, ms, runs };
  }

  /** Django's runner over its test labels, in chunks that halve when a run is ended and grow when one finishes. */
  async djangoPass(suite: Extract<Suite, { kind: 'DjangoRunner' }>, supplied: boolean): Promise<{ counts: Counts; failures: Failure[]; ms: number; runs: number }> {
    const pythonPath = pythonPathOf(suite.pythonPath, supplied);
    const listed = await this.call('glob', { pattern: suite.labels, base: REPOSITORY_DIRECTORY });
    const labels = (await this.whole(listed))
      .split('\n')
      .filter((line) => line.startsWith('/workspace/'))
      .map((line) => line.split('/').slice(-2)[0] ?? '')
      .filter((label) => label !== '')
      .sort();
    let counts: Counts = { ...EMPTY, files: labels.length };
    const failures: Failure[] = [];
    let pending = labels;
    let chunk = 8;
    let ms = 0;
    let runs = 0;
    // Single labels in a row that failed the same way, not by a limit: the runner fails before any test.
    let sameFailures = 0;
    let lastReason = '';
    while (pending.length > 0) {
      if (sameFailures >= 3) {
        this.log(`django: three labels in a row failed before their tests (${lastReason}); the rest are not run`);
        counts = add(counts, { filesUnrun: pending.length });
        failures.push({ scope: 'Run', where: `${pending.length} labels`, message: `not run: the runner fails before its tests (${lastReason})` });
        break;
      }
      if (ms > this.#options.budgetMs) {
        counts = add(counts, { filesUnrun: pending.length });
        failures.push({ scope: 'File', where: `${pending.length} labels`, message: `not run: the study budget of ${Math.round(this.#options.budgetMs / 60000)} minutes for one pass ran out` });
        break;
      }
      const targets = pending.slice(0, chunk);
      const output = this.nextOutput('django').replace(/\.json$/, '.txt');
      const step = await this.call('run_python', { code: djangoProgram(pythonPath, suite.script, targets, output) });
      ms += step.ms;
      runs += 1;
      const text = (await this.read(output)) ?? '';
      const parsed = parseUnittestOutput(text);
      if (parsed.finished) {
        const passed = parsed.ran - parsed.failures - parsed.errors - parsed.skipped - parsed.expectedFailures - parsed.unexpectedSuccesses;
        counts = add(counts, { passed, failed: parsed.failures + parsed.unexpectedSuccesses, errors: parsed.errors, skipped: parsed.skipped, xfailed: parsed.expectedFailures });
        for (const problem of parsed.problems) failures.push({ scope: 'Test', where: problem.where, message: problem.message });
        this.log(`django run ${runs}: ${targets.length} labels, ${parsed.ran} tests in ${step.ms} ms`);
        pending = pending.slice(targets.length);
        chunk = Math.min(chunk * 2, 32);
        sameFailures = 0;
        continue;
      }
      const abort = /REACH-ABORT (.*)/.exec(text)?.[1];
      const reason = endedBy(step) ?? abort ?? firstLine(step.text);
      this.log(`django run ${runs} did not finish (${reason}) on ${targets.length} labels`);
      if (targets.length === 1) {
        counts = add(counts, { filesUnrun: 1 });
        failures.push({ scope: 'File', where: targets[0] ?? '', message: reason });
        pending = pending.slice(1);
        sameFailures = endedBy(step) === undefined && reason === lastReason ? sameFailures + 1 : endedBy(step) === undefined ? 1 : 0;
        lastReason = reason;
      } else chunk = Math.max(1, Math.floor(targets.length / 2));
    }
    return { counts, failures, ms, runs };
  }

  /** The modules a pass reported missing that are not the repository's own. */
  missingModules(failures: readonly Failure[], own: readonly string[]): readonly string[] {
    const out = new Set<string>();
    for (const failure of failures) {
      const module = missingModule(failure.message);
      const root = module?.split('.')[0];
      // A module whose name starts with an underscore is a part of the standard library that Pyodide leaves out, not a distribution.
      if (root !== undefined && !root.startsWith('_') && !own.includes(root)) out.add(root);
    }
    return [...out];
  }

  /** The lock distribution that provides `module`, if any. */
  lockProviderOf(module: string): string | undefined {
    for (const [name, entry] of this.#options.lock.packages) if (entry.imports.includes(module)) return name;
    return undefined;
  }

  /**
   * A Python pass as an agent would make it: install the test requirements
   * and the checkout, run the tests, and when a module turns out missing,
   * install what provides it and run again (at most three times).
   */
  async pythonPass(suite: Extract<Suite, { kind: 'Pytest' | 'DjangoRunner' }>, supplied: boolean, extra: readonly string[]): Promise<{ pass: Pass; missingModules: readonly string[] }> {
    const installed: string[] = [];
    const missing = new Set<string>();
    const installFailures: Failure[] = [];
    let installMs = 0;
    const installAll = async (names: readonly string[]): Promise<void> => {
      const done = await this.install(names);
      installed.push(...done.installed);
      for (const name of done.missing) missing.add(name);
      installFailures.push(...done.failures);
      installMs += done.ms;
    };
    await installAll([...suite.requirements, ...extra]);
    const checkout = await this.installCheckout();
    installMs += checkout.ms;
    if (checkout.installed) installed.push(`-e ${REPOSITORY_DIRECTORY} (${checkout.line.split(':')[0] ?? ''})`);
    const providerOf = (module: string): string => this.lockProviderOf(module) ?? distributionOf(module);
    for (let round = 0; ; round += 1) {
      const runsBefore = this.runs;
      const ran = suite.kind === 'Pytest' ? await this.pytestPass(suite, supplied) : await this.djangoPass(suite, supplied);
      const modules = this.missingModules(ran.failures, suite.modules);
      const providers = [...new Set(modules.map(providerOf))].filter((name) => !this.#installed.has(name) && !this.#unavailable.has(name));
      if (providers.length > 0 && round < 3) {
        this.log(`missing modules ${modules.join(' ')}; installing ${providers.join(' ')} and running again`);
        await installAll(providers);
        continue;
      }
      const absent = modules.filter((module) => !this.#installed.has(providerOf(module)));
      for (const module of absent) missing.add(providerOf(module));
      const install: Install = { installed, missing: [...missing].sort(), ms: installMs };
      return {
        pass: { install, counts: ran.counts, failures: [...installFailures, ...ran.failures], runs: this.runs - runsBefore, ms: ran.ms },
        missingModules: absent,
      };
    }
  }

  // --- JavaScript --------------------------------------------------------------------------------------

  /**
   * Installs the repository's npm dependencies with `npm_install`, as an
   * agent would before running its tests. What it placed is recorded as one
   * entry of `installed`; the packages it named as native addons, which the
   * sandbox cannot use, as `missing`.
   */
  async npmInstall(): Promise<{ readonly install: Install; readonly failures: readonly Failure[] }> {
    const step = await this.call('npm_install', { directory: REPOSITORY_DIRECTORY });
    const text = await this.whole(step);
    if (step.status !== 'Ok') {
      this.log(`npm_install failed in ${step.ms} ms: ${firstLine(text)}`);
      return { install: { installed: [], missing: [], ms: step.ms }, failures: [{ scope: 'Run', where: 'npm_install', message: firstLine(text) }] };
    }
    const placed = /: (\d+) packages? in [^(]*\(([\d,]+) files?, ([^)]+)\)/.exec(text);
    const source = /package-lock\.json|npm-shrinkwrap\.json/.exec(firstLine(text))?.[0] ?? 'resolved against the registry';
    const native = /^Not usable in the sandbox[^:]*: (.*)\.$/m.exec(text)?.[1]?.split(/, (?=[^ ]+@)/).map((entry) => entry.replace(/ \(.*$/, '')) ?? [];
    const what = placed === null ? firstLine(text) : `${placed[1]} npm packages (${placed[3]}, ${source})`;
    this.log(`npm_install: ${what} in ${step.ms} ms`);
    return { install: { installed: [what], missing: native, ms: step.ms }, failures: [] };
  }

  async nodePass(suite: Extract<Suite, { kind: 'NodeTest' }>): Promise<Pass> {
    const npm = await this.npmInstall();
    const exclude = suite.exclude.map(globToRegExp);
    const files: string[] = [];
    for (const pattern of suite.files) {
      const step = await this.call('glob', { pattern, base: REPOSITORY_DIRECTORY });
      const prefix = `/workspace/${REPOSITORY_DIRECTORY}/`;
      for (const line of (await this.whole(step)).split('\n')) {
        if (!line.startsWith(prefix)) continue;
        const relative = line.slice(prefix.length);
        if (!exclude.some((pattern) => pattern.test(relative)) && !files.includes(relative)) files.push(relative);
      }
    }
    if (files.length === 0) throw new Error(`no test files match ${suite.files.join(', ')}`);
    let counts: Counts = { ...EMPTY, files: files.length };
    const failures: Failure[] = [...npm.failures];
    let pending = files;
    let chunk = 10;
    let ms = 0;
    let runs = 0;
    while (pending.length > 0) {
      if (ms > this.#options.budgetMs) {
        counts = add(counts, { filesUnrun: pending.length });
        failures.push({ scope: 'File', where: `${pending.length} files`, message: 'not run: the study budget for one pass ran out' });
        break;
      }
      const batch = pending.slice(0, chunk);
      const step = await this.call('run_tests', { root: REPOSITORY_DIRECTORY, files: batch.map((file) => `${REPOSITORY_DIRECTORY}/${file}`) });
      ms += step.ms;
      runs += 1;
      const report = parseTestReport(await this.whole(step));
      if (!report.ok) {
        const reason = endedBy(step) ?? firstLine(step.text);
        this.log(`run_tests on ${batch.length} files gave no report (${reason})`);
        if (batch.length === 1) {
          counts = add(counts, { filesUnrun: 1 });
          failures.push({ scope: 'File', where: batch[0] ?? '', message: reason });
          pending = pending.slice(1);
        } else chunk = Math.max(1, Math.floor(batch.length / 2));
        continue;
      }
      for (const file of report.value) {
        const where = file.path.replace(`/workspace/${REPOSITORY_DIRECTORY}/`, '');
        if (!file.loaded) {
          counts = add(counts, { filesBroken: 1 });
          failures.push({ scope: 'File', where, message: file.problem.slice(0, 300) });
        }
        for (const test of file.tests) {
          if (test.outcome === 'Passed') counts = add(counts, { passed: 1 });
          else if (test.outcome === 'Skipped') counts = add(counts, { skipped: 1 });
          else {
            counts = add(counts, { failed: 1 });
            failures.push({ scope: 'Test', where: `${where} > ${test.name}`, message: test.message.split('\n')[0]?.slice(0, 300) ?? '' });
          }
        }
      }
      this.log(`run_tests: ${batch.length} files in ${step.ms} ms`);
      pending = pending.slice(batch.length);
      // One file that gave no report should not leave the rest of the suite one file a call.
      chunk = Math.min(10, chunk * 2);
    }
    return { install: npm.install, counts, failures, runs, ms };
  }
}

/** A glob of the data file (`*`, `**`, `?`) as a regular expression over a whole relative path. */
const MODULE_DISTRIBUTIONS: ReadonlyMap<string, string> = new Map([
  ['yaml', 'pyyaml'],
  ['dateutil', 'python-dateutil'],
  ['attr', 'attrs'],
  ['dotenv', 'python-dotenv'],
  ['socks', 'pysocks'],
  ['OpenSSL', 'pyopenssl'],
  ['jwt', 'pyjwt'],
  ['pkg_resources', 'setuptools'],
  ['ephemeral_port_reserve', 'ephemeral-port-reserve'],
  ['pytest_httpbin', 'pytest-httpbin'],
  ['google', 'protobuf'],
  ['railroad', 'railroad-diagrams'],
]);

/** The distribution that most likely provides a module: a known exception, or the module's own name. */
export function distributionOf(module: string): string {
  return normalizePackageName(MODULE_DISTRIBUTIONS.get(module) ?? module);
}

function commandOf(suite: Suite, withoutAddopts: boolean): string {
  switch (suite.kind) {
    case 'Pytest':
      return `install ${suite.requirements.join(' ')}; install -e ${REPOSITORY_DIRECTORY}; run_python: sys.path[:0] = ${JSON.stringify(pythonPathOf(suite.pythonPath, false))}; os.chdir('/workspace/repo'); pytest.main(${JSON.stringify([...PYTEST_OPTIONS, ...(withoutAddopts ? PYTEST_WITHOUT_ADDOPTS : []), ...suite.paths])})`;
    case 'DjangoRunner':
      return `install ${suite.requirements.join(' ')}; install -e ${REPOSITORY_DIRECTORY}; run_python: os.chdir('/workspace/repo/tests'); runtests.py --parallel=1 --noinput <labels>, in chunks of labels`;
    case 'NodeTest':
      return `npm_install directory=repo; run_tests root=repo files=${suite.files.join(' ')}${suite.exclude.length > 0 ? ` (not ${suite.exclude.join(' ')})` : ''}, ten files a call`;
  }
}

type Examined = Omit<RepositoryResult, 'peakMemoryMiB' | 'ms'>;

function examined(repository: Repository, command: string, bringIn: BringIn, pass: Pass, blockers: RepositoryResult['blockers'], whatIf: RepositoryResult['whatIf']): Examined {
  const fetchBlocker = bringIn.kind === 'Imported' || bringIn.kind === 'Failed' ? summarise([{ scope: 'Run', where: 'git_fetch', message: bringIn.gitFetch }], []) : [];
  return {
    name: repository.name,
    commit: repository.commit,
    group: repository.group,
    ci: repository.ci,
    command,
    bringIn,
    outcome: bringIn.kind === 'Failed' ? 'Blocked' : outcomeOf(pass.counts),
    pass,
    blockers: [...fetchBlocker, ...blockers],
    whatIf,
  };
}

async function examine(study: Study, repository: Repository, options: StudyOptions): Promise<Examined> {
  const bringIn = await study.bringIn();
  const suite = repository.suite;
  const notRun: RepositoryResult['whatIf'] = { kind: 'NotRun' };
  if (bringIn.kind === 'Failed') {
    const failures: Failure[] = [{ scope: 'Run', where: 'bring in', message: bringIn.importing }];
    const pass: Pass = { install: { installed: [], missing: [], ms: 0 }, counts: { ...EMPTY, filesUnrun: 1 }, failures, runs: 0, ms: 0 };
    return examined(repository, commandOf(suite, false), bringIn, pass, summarise(failures, []), notRun);
  }
  if (suite.kind === 'NodeTest') {
    const pass = await study.nodePass(suite);
    return examined(repository, commandOf(suite, false), bringIn, pass, summarise(pass.failures, []), notRun);
  }
  const first = await study.pythonPass(suite, false, []);
  const blockers = summarise(first.pass.failures, suite.modules);
  const withoutAddopts = first.pass.failures.some((failure) => failure.where === 'pytest options');
  const ownMissing = blockers.some((blocked) => blocked.blocker === 'NeedsCompile');
  const wanted = first.pass.install.missing;
  if (!options.whatIf || wanted.length === 0 || ownMissing) return examined(repository, commandOf(suite, withoutAddopts), bringIn, first.pass, blockers, notRun);

  // The what-if pass: supply what `install` lacks and run again; a module still missing is supplied in a further round.
  const site = mkdtempSync(join(options.cache, 'site-'));
  const supplied: string[] = [];
  const native: string[] = [];
  const have = new Set<string>();
  let fromLock: string[] = [];
  let toSupply = wanted;
  let second = first;
  for (let round = 0; round < 3 && toSupply.length > 0; round += 1) {
    const supply = await supplyWheels(toSupply, have, options.lock, join(site, SUPPLIED_SITE));
    for (const entry of supply.supplied) have.add(normalizePackageName(entry.split('==')[0] ?? ''));
    for (const name of toSupply) have.add(normalizePackageName(name));
    supplied.push(...supply.supplied);
    // install has already taken every pure wheel the index has: nothing new to supply means nothing new to run.
    if (supply.supplied.length === 0 && supply.fromLock.every((name) => fromLock.includes(name))) {
      native.push(...supply.native.filter((name) => !native.includes(name)));
      study.log(`what-if round ${round + 1}: nothing to supply that install did not have (no pure wheel: ${supply.native.join(' ') || 'none'})`);
      break;
    }
    native.push(...supply.native.filter((name) => !native.includes(name)));
    fromLock = [...fromLock, ...supply.fromLock];
    study.log(`what-if round ${round + 1}: supplied ${supply.supplied.join(' ') || 'nothing'}; from the lock ${supply.fromLock.join(' ') || 'nothing'}; no pure wheel ${supply.native.join(' ') || 'none'}`);
    if (supply.supplied.length > 0) {
      const imported = await study.importDirectory(site);
      if ('error' in imported) throw new Error(`the supplied wheels cannot be imported: ${imported.error}`);
    }
    second = await study.pythonPass(suite, true, fromLock);
    toSupply = second.missingModules.map(distributionOf).filter((name) => !have.has(name));
  }
  if (second === first) return examined(repository, commandOf(suite, withoutAddopts), bringIn, first.pass, blockers, notRun);
  const whatIf: RepositoryResult['whatIf'] = { kind: 'Run', outcome: outcomeOf(second.pass.counts), blockers: summarise(second.pass.failures, suite.modules), supplied, native, pass: second.pass };
  return examined(repository, commandOf(suite, withoutAddopts), bringIn, first.pass, blockers, whatIf);
}

/** Studies one repository in a fresh session and directory. */
export async function studyRepository(repository: Repository, options: StudyOptions): Promise<RepositoryResult> {
  const started = Date.now();
  const steering = new Steering('anthropic');
  const directory = mkdtempSync(join(tmpdir(), 'fwa-reach-'));
  const memory = sampleChildMemory(2000);
  const opened = await openNodeSession({
    host: nodeHost(),
    directory,
    session: 'reach',
    configText: studyConfig(),
    // No model is called. The key is distinctive all the same: the egress proxy redacts a secret's value wherever a
    // response holds it, and a common word is in some packuments ("unused" is, in postcss-discard-unused's).
    environment: { ANTHROPIC_API_KEY: 'sk-ant-reach-study-no-model-is-called-7f3e' },
    fetch: globalThis.fetch,
    providers: [steering.provider],
    telemetry: silentTelemetry,
    notify: () => undefined,
    evaluation: none,
  });
  steering.watch(() => isIdle(opened));
  let peakBytes = 0;
  let result: Examined;
  try {
    opened.session.send(`Bring in ${repository.remote} at ${repository.commit} and run its tests.`, 'Next');
    result = await examine(new Study(opened, steering, options, repository), repository, options);
    await steering.finish('Done.');
    await opened.session.settled();
    while (!isIdle(opened)) await new Promise((resolve) => setTimeout(resolve, 50));
  } finally {
    // Read before the realm ends, so that its process is still there to be read.
    peakBytes = memory.stop();
    await opened.workspace.terminate();
    rmSync(directory, { recursive: true, force: true });
  }
  return { ...result, peakMemoryMiB: Math.round(peakBytes / (1024 * 1024)), ms: Date.now() - started };
}
