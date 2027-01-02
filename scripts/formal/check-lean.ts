import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { observeMounts } from './environment/cache.ts';
import type { PinCheck } from './imports/observe.ts';
import type { ChargeCheck } from './model/observe.ts';
import type { PrefixCheck } from './halt/observe.ts';
import type { Window, WriteCheck } from './observe.ts';

const read = (file: string) => readFileSync(join(import.meta.dirname, file), 'utf8');
const reports = ['requiredMount', 'requiredExport', 'requiredReplacement', 'requiredPin', 'requiredPrefix', 'requiredCheckpoint', 'requiredNoCheckpoint', 'requiredSuffix', 'requiredWrite', 'requiredCharge'].map(name => `'${name}' does not depend on any axioms`);

function audit(lines: string[]) {
  assert.deepEqual(lines.splice(0, reports.length), reports, 'unapproved Lean dependencies');
}

type Decision = { rows: string; accepted: boolean };

export function checkLean(work: string, windows: Window[], writes: WriteCheck[], prefixes: PrefixCheck[], charges: ChargeCheck[], pins: PinCheck[], { observed: exports, publication }: { observed: Decision[]; publication: Decision[] }) {
  // Start with an empty module directory. Ignore local compiled files and external LEAN_PATH.
  const toolchain = read('lean-toolchain');
  writeFileSync(join(work, 'lean-toolchain'), toolchain);
  const options = { cwd: work, env: { ...process.env, LEAN_PATH: work }, encoding: 'utf8' as const };
  const version = toolchain.trim().split(':v')[1];
  assert.ok(execFileSync('lean', ['--version'], options).includes(`version ${version},`));

  function compile(name: string, contents: string) {
    writeFileSync(join(work, name + '.lean'), contents);
    const result = spawnSync('lean', ['-o', name + '.olean', name + '.lean'], options);
    if (result.error) throw result.error;
    assert.equal(result.status, 0, result.stdout + result.stderr);
  }

  for (const name of ['Contract', 'Checkpoint', 'Write', 'Prefix', 'Charge', 'Import', 'Export', 'Cache', 'Audit']) {
    const source = read(name + '.lean');
    assert.doesNotMatch(source, /\b(axiom|sorry|admit|native_decide|unsafe|partial)\b/);
    if (name === 'Audit') writeFileSync(join(work, 'Audit.lean'), source);
    else compile(name, source);
  }

  const logs = prefixes.map(p => 'P' + [p.start, ...p.indices.map(index => index ?? 'X')].join(','));
  const mounts = observeMounts();
  const input = [...mounts.map(m => 'C' + m.rows), ...[...exports, ...publication].map(e => 'E' + e.rows), ...pins.map(p => 'I' + p.history), ...logs, ...charges.map(c => 'B' + c.messages), ...windows.map(w => 'L' + w.tags), ...writes.map(w => 'M' + w.messages)].join('\n') + '\n';
  const run = spawnSync('lean', ['--run', 'Audit.lean'], { ...options, input });
  if (run.error) throw run.error;
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const lines = run.stdout.trim().split('\n');
  audit(lines);
  assert.equal(mounts.length, 81);
  for (const m of mounts) assert.equal(lines.shift(), String(m.accepted), `cache decision for ${m.rows}`);
  assert.equal(mounts.filter(m => m.accepted).length, 4);
  assert.equal(exports.length, 72);
  for (const e of exports) assert.equal(lines.shift(), String(e.accepted), `export decision for ${e.rows}`);
  assert.equal(exports.filter(e => e.accepted).length, 8);
  assert.equal(publication.length, 24);
  for (const e of publication) assert.equal(lines.shift(), String(e.accepted), `patch publication for ${e.rows}`);
  assert.equal(publication.filter(e => e.accepted).length, 2);
  assert.ok(pins.some(p => p.history === '1,1:1,2:1,1:3,1:1'));
  for (const p of pins) assert.equal(lines.shift(), p.base, `comparison base for ${p.history}`);
  assert.ok(prefixes.some(p => p.applied === 0) && prefixes.some(p => p.applied > 0));
  for (const [i, p] of prefixes.entries()) assert.equal(lines.shift(), String(p.applied), logs[i]);
  for (const first of ['0', '120']) assert.ok(charges.some(c => c.messages.split(',').slice(-2).join(',') === first + ',1019'));
  for (const c of charges) assert.equal(lines.shift(), c.balance, `pending and spend for ${c.messages}`);
  assert.ok(windows.some(w => /C.*C/.test(w.tags)) && windows.some(w => /C\.+$/.test(w.tags)));
  assert.ok(windows.some(w => /^\.+$/.test(w.tags)));
  assert.deepEqual(lines.splice(0, windows.length), windows.map(w => String(w.rows)), 'Lean suffix lengths vs ActorRunner reads');
  for (const pattern of [/W/, /R/, /T\.*W/]) assert.ok(writes.some(w => pattern.test(w.messages)), String(pattern));
  assert.equal(lines.length, writes.length);
  for (const [i, w] of writes.entries()) assert.equal(lines[i], w.counts, `success, unknown and late counts for ${w.messages}`);
  console.log(`Lean: zero axioms. Checked ${mounts.length} mount decisions, ${exports.length} export decisions, ${publication.length} patch replacements, ${pins.length} import bases, ${windows.length} restores, ${prefixes.length} damaged log reads, ${charges.length} model prefixes and ${writes.length} write prefixes.`);

  // Negative controls run only on temporary copies, after all real evidence is checked.
  // Bypass the source lint here so the imported dependency audit has to catch the hole.
  const proof = read('Checkpoint.lean');
  const bogus = proof.replace('theorem checkpointRecovery', 'axiom testOnlyHole : False\ntheorem checkpointRecovery')
    .replace('scan initial log []', 'False.elim testOnlyHole');
  compile('Checkpoint', bogus);
  const unsound = spawnSync('lean', ['Audit.lean'], options);
  assert.equal(unsound.status, 0, unsound.stdout + unsound.stderr);
  assert.match(unsound.stdout, /'requiredCheckpoint' depends on axioms: \[testOnlyHole\]/);
  assert.throws(() => audit(unsound.stdout.trim().split('\n')), /unapproved Lean dependencies/);

  // Even a proof with zero dependencies can take an impossible extra premise.
  const conditional = proof.replace('theorem checkpointRecovery', 'theorem checkpointRecovery (extra : False)')
    .replace('scan initial log []', 'False.elim extra');
  compile('Checkpoint', conditional);
  const vacuous = spawnSync('lean', ['Audit.lean'], options);
  assert.notEqual(vacuous.status, 0);
  assert.match(vacuous.stdout + vacuous.stderr, /type mismatch/i);
  assert.match(vacuous.stdout + vacuous.stderr, /False/);
  console.log('Lean: detected an imported axiom and rejected an impossible premise.');
}
