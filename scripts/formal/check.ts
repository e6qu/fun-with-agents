import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { checkLean } from './check-lean.ts';
import { observe } from './observe.ts';

const source = import.meta.dirname;
const work = mkdtempSync(join(tmpdir(), 'recovery-'));
const read = (file: string) => readFileSync(join(source, file), 'utf8');
const { windows, traces, writes } = observe(work, process.argv.includes('--trace'));

function toolsJar() {
  const version = '1.8.0';
  const expected = 'b6cd3c359d6b9f5ee8af6699fb8e0e87606cbbff644954fbe79fd8f4b68da6f7';
  const cache = resolve(source, '../../.toolchains');
  const jar = join(cache, `tla2tools-${version}.jar`);
  const bytes = existsSync(jar) ? readFileSync(jar) : execFileSync('curl', [
    '-fsSL', '--retry', '3', `https://github.com/tlaplus/tlaplus/releases/download/v${version}/tla2tools.jar`,
  ], { maxBuffer: 8 * 1024 * 1024 });
  assert.equal(createHash('sha256').update(bytes).digest('hex'), expected, `bad checksum for ${jar}`);
  if (!existsSync(jar)) {
    mkdirSync(cache, { recursive: true });
    writeFileSync(jar, bytes);
  }
  return jar;
}

function tlc() {
  const jar = toolsJar();
  const model = read('Recovery.tla');
  const safety = read('Safety.tla');
  const conformance = read('Conformance.tla');
  const config = read('Conformance.cfg');
  assert.doesNotMatch(model + safety + conformance, /\b(ASSUME|ASSUMPTION|AXIOM)\b/);
  assert.doesNotMatch(model + safety, /\b(Traces|Observations)\b/);
  assert.equal(config.trim(), 'INIT Init\nNEXT Next\nINVARIANT Conservation DispatchSafety ResponseSafety Conforms Covered');

  function observations(subset: typeof traces) {
    const evidence = subset.map(trace => {
      const states = trace.map(state => Object.entries(state).map(([field, n]) => {
        assert.ok(Number.isSafeInteger(n) && Number(n) >= 0);
        return `${field} |-> ${n}`;
      }).join(', '));
      return `<<[${states.join('],\n    [')}]>>`;
    });
    writeFileSync(join(work, 'Observations.tla'), `---- MODULE Observations ----\nTraces == {\n${evidence.join(',\n')}\n}\n====\n`);
  }
  observations(traces);

  function check(spec: string, cfg: string) {
    writeFileSync(join(work, 'Recovery.tla'), spec);
    writeFileSync(join(work, 'Safety.tla'), safety);
    writeFileSync(join(work, 'Conformance.tla'), conformance);
    writeFileSync(join(work, 'Conformance.cfg'), cfg);
    const result = spawnSync('java', ['-Xmx256m', '-XX:+UseParallelGC', '-cp', jar, 'tlc2.TLC', '-workers', '1', 'Conformance'], {
      cwd: work, encoding: 'utf8', timeout: 60_000,
    });
    if (result.error) throw result.error;
    return { status: result.status, log: result.stdout + result.stderr };
  }

  const run = check(model, config);
  assert.equal(run.status, 0, run.log);
  assert.match(run.log, /\b14 distinct states found\b/, run.log);
  console.log(`TLC: 14 reachable states, all transitions covered by ${traces.length} SQLite traces.`);

  // Drop the outbox insert. The conservation invariant itself must find the loss
  // even when we disable the independent checks against the implementation.
  const broken = check(model.replace('!.pending = @ + 1', '!.pending = @'), 'INIT Init\nNEXT Next\nINVARIANT Conservation\n');
  assert.notEqual(broken.status, 0);
  assert.match(broken.log, /Invariant Conservation is violated/, broken.log);
  console.log('TLC: rejected a missing outbox insert.');

  const repeated = check(model.replace('!.ready = @ - 1', '!.ready = @'), 'INIT Init\nNEXT Next\nINVARIANT DispatchSafety\n');
  assert.notEqual(repeated.status, 0);
  assert.match(repeated.log, /Invariant DispatchSafety is violated/, repeated.log);
  console.log('TLC: rejected a dispatch that left its entry ready.');

  const lost = check(model.replace('!.failed = @ + 1', '!.failed = @'), 'INIT Init\nNEXT Next\nINVARIANT ResponseSafety\n');
  assert.notEqual(lost.status, 0);
  assert.match(lost.log, /Invariant ResponseSafety is violated/, lost.log);
  console.log('TLC: rejected a missing timeout error.');

  const silent = check(model.replace('!.late = @ + 1', '!.late = @'), 'INIT Init\nNEXT Next\nINVARIANT ResponseSafety\n');
  assert.notEqual(silent.status, 0);
  assert.match(silent.log, /Invariant ResponseSafety is violated/, silent.log);
  console.log('TLC: rejected a missing late-answer error.');

  // Every remaining execution is legal. The absent deadline witnesses
  // must still fail coverage, independently of forward conformance.
  observations(traces.filter(trace => !trace.some(s => s.timeouts > 0)));
  const uncovered = check(model, config);
  assert.notEqual(uncovered.status, 0);
  assert.match(uncovered.log, /Invariant Covered is violated/, uncovered.log);
  console.log('TLC: rejected missing deadline coverage.');
  observations(traces);

  // Conversely, corrupt only the evidence. A valid model must reject a duplicate dispatch.
  const path = join(work, 'Observations.tla');
  writeFileSync(path, readFileSync(path, 'utf8').replace('sent |-> 1', 'sent |-> 2'));
  const mismatch = check(model, config);
  assert.notEqual(mismatch.status, 0);
  assert.match(mismatch.log, /Invariant Conforms is violated|invariant of Conforms is equal to FALSE/, mismatch.log);
  console.log('TLC: rejected a duplicate dispatch in the observations.');
}

checkLean(work, windows, writes);
tlc();
