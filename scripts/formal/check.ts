import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { observe } from './observe.ts';

const source = import.meta.dirname;
const work = mkdtempSync(join(tmpdir(), 'recovery-'));
const read = (file: string) => readFileSync(join(source, file), 'utf8');
const { windows, traces } = observe(work, process.argv.includes('--trace'));

function lean() {
  const proof = read('Checkpoint.lean');
  assert.doesNotMatch(proof, /\b(axiom|sorry|admit|native_decide|unsafe|partial)\b/);
  const version = read('lean-toolchain').trim().split(':v')[1];
  assert.ok(execFileSync('lean', ['--version'], { cwd: source, encoding: 'utf8' }).includes(`version ${version},`));
  const result = spawnSync('lean', ['--run', 'Checkpoint.lean'], {
    cwd: source, encoding: 'utf8', input: windows.map(w => w.tags + '\n').join(''),
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const [audit, ...sizes] = result.stdout.trim().split('\n');
  assert.equal(audit, "'checkpointRecovery' does not depend on any axioms");
  assert.ok(windows.some(w => /C.*C/.test(w.tags)) && windows.some(w => /C\.+$/.test(w.tags)));
  assert.ok(windows.some(w => /^\.+$/.test(w.tags)));
  assert.deepEqual(sizes, windows.map(w => String(w.rows)), 'Lean suffix lengths vs ActorRunner reads');
  console.log(`Lean: ${audit}. Checked ${windows.length} restores.`);
}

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
  const conformance = read('Conformance.tla');
  const config = read('Conformance.cfg');
  assert.doesNotMatch(model + conformance, /\b(ASSUME|ASSUMPTION|AXIOM)\b/);
  assert.doesNotMatch(model, /\b(Traces|Observations)\b/);
  assert.equal(config.trim(), 'INIT Init\nNEXT Next\nINVARIANT Conservation DispatchSafety Conforms Covered');

  const evidence = traces.map(trace => {
    const states = trace.map(state => Object.entries(state).map(([field, n]) => {
      assert.ok(Number.isSafeInteger(n) && Number(n) >= 0);
      return `${field} |-> ${n}`;
    }).join(', '));
    return `<<[${states.join('],\n    [')}]>>`;
  });
  writeFileSync(join(work, 'Observations.tla'), `---- MODULE Observations ----\nTraces == {\n${evidence.join(',\n')}\n}\n====\n`);

  function check(spec: string, cfg: string) {
    writeFileSync(join(work, 'Recovery.tla'), spec);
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
  assert.match(run.log, /\b9 distinct states found\b/, run.log);
  console.log(`TLC: 9 reachable states, all transitions covered by ${traces.length} SQLite traces.`);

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

  // Conversely, corrupt only the evidence. A valid model must reject a duplicate dispatch.
  const path = join(work, 'Observations.tla');
  writeFileSync(path, readFileSync(path, 'utf8').replace('sent |-> 1', 'sent |-> 2'));
  const mismatch = check(model, config);
  assert.notEqual(mismatch.status, 0);
  assert.match(mismatch.log, /Invariant Conforms is violated|invariant of Conforms is equal to FALSE/, mismatch.log);
  console.log('TLC: rejected a duplicate dispatch in the observations.');
}

lean();
tlc();
