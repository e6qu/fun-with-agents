import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { TLC_VERSION, TLC_SHA256 } from './tlc-toolchain.ts';
import { checkLean } from './check-lean.ts';
import { observeCancellations } from './cancel/observe.ts';
import { observeExports } from './environment/exports.ts';
import { observeReuse } from './reuse/observe.ts';
import { observeEnvironment } from './environment/observe.ts';
import { observeImports, observePins } from './imports/observe.ts';
import { observeHalts } from './halt/observe.ts';
import { observeModels } from './model/observe.ts';
import { observeReplicas } from './replica/observe.ts';
import { observeRewinds } from './rewind/observe.ts';
import { observe } from './observe.ts';

const source = import.meta.dirname;
const work = mkdtempSync(join(tmpdir(), 'recovery-'));
const read = (file: string) => readFileSync(join(source, file), 'utf8');
const verbose = process.argv.includes('--trace');
const { windows, traces, writes } = observe(work, verbose);
const imports = observeImports(work, verbose);
const halts = observeHalts(work, verbose);
const models = observeModels(work, verbose);
const replicas = observeReplicas(work, verbose);
const rewinds = observeRewinds(work, verbose);
const cancellations = await observeCancellations(work, verbose);

function toolsJar() {
  const cache = resolve(source, '../../.toolchains');
  const jar = join(cache, `tla2tools-${TLC_VERSION}-${TLC_SHA256}.jar`);
  const bytes = existsSync(jar) ? readFileSync(jar) : execFileSync('curl', [
    '-fsSL', '--retry', '3', `https://github.com/tlaplus/tlaplus/releases/download/v${TLC_VERSION}/tla2tools.jar`,
  ], { maxBuffer: 8 * 1024 * 1024 });
  assert.equal(createHash('sha256').update(bytes).digest('hex'), TLC_SHA256, `bad checksum for ${jar}. See CONTRIBUTING.md before changing the TLC pin`);
  if (!existsSync(jar)) {
    mkdirSync(cache, { recursive: true });
    writeFileSync(jar, bytes);
  }
  return jar;
}

type Traces = ReadonlyArray<ReadonlyArray<Record<string, number>>>;

function tlc(jar: string, directory: string, cases: Traces, invariants: string, states: number) {
  const model = read(join(directory, 'Recovery.tla'));
  const safety = read(join(directory, 'Safety.tla'));
  const conformance = read('Conformance.tla');
  const config = read(join(directory, 'Conformance.cfg'));
  assert.doesNotMatch(model + safety + conformance, /\b(ASSUME|ASSUMPTION|AXIOM)\b/);
  assert.doesNotMatch(model + safety, /\b(Traces|Observations)\b/);
  assert.equal(config.trim(), `INIT Init\nNEXT Next\nINVARIANT ${invariants} Conforms Covered`);

  function observations(subset: Traces) {
    const evidence = subset.map(trace => {
      const states = trace.map(state => Object.entries(state).map(([field, n]) => {
        assert.ok(Number.isSafeInteger(n) && Number(n) >= 0);
        return `${field} |-> ${n}`;
      }).join(', '));
      return `<<[${states.join('],\n    [')}]>>`;
    });
    writeFileSync(join(work, 'Observations.tla'), `---- MODULE Observations ----\nTraces == {\n${evidence.join(',\n')}\n}\n====\n`);
  }
  observations(cases);

  function check(spec: string, cfg: string) {
    writeFileSync(join(work, 'Recovery.tla'), spec);
    writeFileSync(join(work, 'Safety.tla'), safety);
    writeFileSync(join(work, 'Conformance.tla'), conformance);
    writeFileSync(join(work, 'Conformance.cfg'), cfg);
    // TLC 1.7.4 names its state directory with second precision. A
    // rejected mutant can leave it behind for the next invocation.
    const stateRoot = mkdtempSync(join(work, 'states-'));
    const result = spawnSync('java', ['-Xmx256m', '-XX:+UseParallelGC', '-cp', jar, 'tlc2.TLC', '-workers', '1', '-metadir', stateRoot, 'Conformance'], {
      cwd: work, encoding: 'utf8', timeout: 60_000,
    });
    if (result.error) throw result.error;
    return { status: result.status, log: result.stdout + result.stderr };
  }

  const run = check(model, config);
  assert.equal(run.status, 0, run.log);
  assert.match(run.log, new RegExp(`\\b${states} distinct states found\\b`), run.log);
  console.log(`TLC ${directory === '.' ? 'write' : directory}: ${states} reachable states, all transitions covered by ${cases.length} SQLite traces.`);

  // Exercise each safety invariant without the independent conformance checks.
  function reject(before: string, after: string, property: string) {
    const mutant = model.replace(before, after);
    assert.notEqual(mutant, model, `missing mutation target ${before}`);
    const result = check(mutant, `INIT Init\nNEXT Next\nINVARIANT ${property}\n`);
    assert.notEqual(result.status, 0);
    assert.ok(result.log.includes(`Invariant ${property} is violated`), result.log);
    console.log(`TLC: ${property} rejected replacing ${before} with ${after}.`);
  }
  return { reject, observations, verify: () => check(model, config) };
}

function checkWrites(jar: string) {
  const { reject, observations, verify } = tlc(jar, '.', traces, 'Conservation DispatchSafety ResponseSafety', 14);
  reject('!.pending = @ + 1', '!.pending = @', 'Conservation');
  reject('!.ready = @ - 1', '!.ready = @', 'DispatchSafety');
  reject('!.failed = @ + 1', '!.failed = @', 'ResponseSafety');
  reject('!.late = @ + 1', '!.late = @', 'ResponseSafety');

  // Every remaining execution is legal. The absent deadline witnesses
  // must still fail coverage, independently of forward conformance.
  observations(traces.filter(trace => !trace.some(s => s.timeouts > 0)));
  const uncovered = verify();
  assert.notEqual(uncovered.status, 0);
  assert.match(uncovered.log, /Invariant Covered is violated/, uncovered.log);
  console.log('TLC: rejected missing deadline coverage.');
  observations(traces);

  // Conversely, corrupt only the evidence. A valid model must reject a duplicate dispatch.
  const path = join(work, 'Observations.tla');
  writeFileSync(path, readFileSync(path, 'utf8').replace('sent |-> 1', 'sent |-> 2'));
  const mismatch = verify();
  assert.notEqual(mismatch.status, 0);
  assert.match(mismatch.log, /Invariant Conforms is violated|invariant of Conforms is equal to FALSE/, mismatch.log);
  console.log('TLC: rejected a duplicate dispatch in the observations.');
}

function checkHalts(jar: string) {
  const { reject } = tlc(jar, 'halt', halts.traces, 'HaltIntegrity ReportIntegrity', 6);
  reject('x.tries < 3', 'x.tries < 2', 'HaltIntegrity');
  reject('!.marker = 1', '!.marker = 0', 'HaltIntegrity');
  reject('!.pending = @ + 1', '!.pending = @', 'ReportIntegrity');
  reject('!.pending = @ - 1', '!.pending = @', 'ReportIntegrity');
}

function checkModels(jar: string) {
  const { reject } = tlc(jar, 'model', models.traces, 'Obligation Accounting', 28);
  reject('!.ticket = @ + 1', '!.ticket = @', 'Obligation');
  reject('!.outstanding = 0', '!.outstanding = 1', 'Obligation');
  reject('!.requests = @ + 1', '!.requests = @ + x.waiting', 'Accounting');
  reject('!.rejected = @ + 1', '!.rejected = @ + 1, !.spend = @ + 1019', 'Accounting');
}

function checkReplicas(jar: string) {
  const { reject } = tlc(jar, 'replica', replicas, 'AtomicImage Acknowledgement', 38);
  reject('!.seal = 1', '!.seal = 1, !.left = 1, !.right = 1, !.manifest = 1', 'AtomicImage');
  reject('!.right = 1', '!.right = 0', 'AtomicImage');
  reject('kind # 7', 'kind # 7 /\\ kind # 8', 'AtomicImage');
  reject('kind = 1', 'kind > 0', 'Acknowledgement');
  reject('!.rejected = @ + 1', '!.rejected = @', 'Acknowledgement');
}

function checkImports(jar: string) {
  const { reject } = tlc(jar, 'imports', imports, 'Visibility Durability', 27);
  reject('!.last = 1', '!.last = 0', 'Visibility');
  reject('x.other = 1', 'x.other = 2', 'Visibility');
  reject('!.draft = 0', '!.draft = 0, !.other = 0', 'Visibility');
  reject('!.receipt = 1', '!.receipt = 0', 'Durability');
  reject('!.returned = x.receipt', '!.returned = 0', 'Durability');
  reject('x.blocked = 1 THEN y', 'x.blocked = 2 THEN y', 'Visibility');
  reject('!.copied = @ + 1', '!.copied = @', 'Visibility');
  reject('x.pending = 1', 'x.pending = 2', 'Visibility');
  reject('!.copied = 0, !.pending = 0', '!.copied = 0, !.pending = 1', 'Visibility');
  reject('!.pins = @ + 1', '!.pins = @ + 2', 'Durability');
}

function checkRewinds(jar: string) {
  const { reject } = tlc(jar, 'rewind', rewinds, 'Obligation Publication Protection', 13);
  reject('x.interrupted = 1 \\/ x.present = 1', 'x.present = 1', 'Protection');
  reject('x.interrupted = 1 \\/ x.present = 1', 'x.interrupted = 1', 'Protection');
  reject('!.changed = 1', '!.changed = 1, !.journal = 0', 'Obligation');
  reject('x.changed = 0 THEN', 'x.changed = 2 THEN', 'Obligation');
  reject('!.reader = 1', '!.reader = 0', 'Publication');
  reject('!.issued = @ + 2', '!.issued = @ + 3', 'Publication');
  reject('!.ackA = 1', '!.ackA = 0', 'Publication');
}

function checkCancellation(jar: string) {
  const { reject } = tlc(jar, 'cancel', cancellations, 'Dispatch Completion', 19);
  reject('IF x.result = 0', 'IF x.result <= 2', 'Dispatch');
  reject('!.kills = @ + 1', '!.kills = @', 'Dispatch');
  reject('!.peer = 1', '!.peer = 2', 'Completion');
  reject('!.stop = 1, !.result = 2', '!.stop = 1, !.result = 0', 'Completion');
}

checkLean(work, windows, writes, halts.prefixes, models.charges, observePins(work), await observeExports(work));
const jar = toolsJar();
checkWrites(jar);
checkHalts(jar);
checkModels(jar);
checkReplicas(jar);
checkRewinds(jar);
checkImports(jar);
{
  const { reject } = tlc(jar, 'environment', observeEnvironment(work, verbose), 'Atomicity FileContents Cleanup Response', 11);
  reject('!.middle = 4', '!.middle = 2', 'FileContents');
  reject('!.middle = 4', '!.left = 4', 'FileContents');
  reject('!.saved = x.middle', '!.saved = 4', 'FileContents');
  reject('op = 6', 'op = 9', 'FileContents');
  reject('op = 7', 'op = 9', 'FileContents');
  reject('op = 8', 'op = 9', 'FileContents');
  reject('!.last = 1', '!.last = 0', 'Atomicity');
  reject('x.other = 1', 'x.other = 2', 'Atomicity');
  reject('op = 2 THEN', 'op = 3 THEN', 'Atomicity');
  reject('!.op = 5, !.staged = 0', '!.op = 5, !.staged = 1', 'Cleanup');
  reject('!.runnable = 1', '!.runnable = 0', 'Atomicity');
  reject('!.accepted = 1', '!.accepted = 0', 'Response');
}
{
  const { reject } = tlc(jar, 'reuse', observeReuse(work, verbose), 'Isolation Sharing Response', 8);
  reject('!.mode = 1', '!.mode = 1, !.baseMode = 1', 'Isolation');
  reject('x.live # 1', 'x.live = 3', 'Isolation');
  reject('op # 1', 'op = 2', 'Isolation');
  reject('!.refs = @ + 1', '!.refs = @', 'Sharing');
  reject('!.refs = @ - 1', '!.refs = @', 'Sharing');
  reject('!.accepted = 1', '!.accepted = 0', 'Response');
}
checkCancellation(jar);
