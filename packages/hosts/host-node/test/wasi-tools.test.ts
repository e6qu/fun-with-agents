// The WASI tools (D5, 7.4) through a real realm: the shipped tools on real
// files in the layered filesystem, by name from the shell and as programs of
// their own; the path rules; and the limits of 7.1. The realm is also given
// the test programs of packages/sandbox/wasm-tools/test/fixtures/wasi as tools, for
// what the shipped ones cannot be made to do: break, and not be commands.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { Count, EffectId, Millis, WorkspacePath, sha256Hex, textPayload, utf8Decode } from '@fwa/core';
import type { ExecRequest, LayerId, Program } from '@fwa/core';
import type { ProcessResult } from '@fwa/ports';
import { wasiToolPins } from '@fwa/wasm-tools';
import { observer } from '@fwa/runtime';
import { NodeWorkspace, silentTelemetry } from '../src/index.ts';
import type { NodeWorkspaceOptions } from '../src/index.ts';
import { repoRoot, tempDirectory, workspaceOptions } from './support.ts';

function must<T>(result: { ok: true; value: T } | { ok: false }): T {
  if (result.ok) return result.value;
  throw new Error('test value did not parse');
}
const path = (text: string) => must(WorkspacePath.parse(text));
const count = (n: number) => must(Count.parse(n));
const text = (bytes: Uint8Array): string => {
  const decoded = utf8Decode(bytes);
  return decoded.kind === 'Text' ? decoded.text : '<binary>';
};

const MIB = 1024 * 1024;
let counter = 0;
const EVERYTHING: ExecRequest['access'] = { readable: [path('/')], writable: [path('/workspace')], protected: [] };

interface Asked {
  readonly limits?: Partial<ExecRequest['limits']>;
  readonly access?: ExecRequest['access'];
  readonly cwd?: string;
  readonly random?: number;
}

function request(layer: LayerId, program: Program, asked: Asked = {}): ExecRequest {
  return {
    execution: must(EffectId.parse(`main#${++counter}:exec`)),
    layer,
    cwd: path(asked.cwd ?? '/workspace'),
    program,
    access: asked.access ?? EVERYTHING,
    limits: { wallMs: count(20_000), memoryBytes: count(64 * MIB), outputBytes: count(64 * 1024), hostCalls: count(50), ...asked.limits },
    seed: { time: must(Millis.parse(1_700_000_000_000)), random: asked.random ?? 42 },
  };
}

const fixture = (name: string): string => join(repoRoot, 'packages/sandbox/wasm-tools/test/fixtures/wasi', name);
const fixtureTool = (name: string, file: string) => ({ name, wasm: fixture(file), sha256: sha256Hex(readFileSync(fixture(file))) });

function options(directory: string, extra: NodeWorkspaceOptions['realm']['wasiTools']): NodeWorkspaceOptions {
  const base = workspaceOptions(directory, '', { hardKillGraceMs: 300 });
  return { ...base, realm: { ...base.realm, wasiTools: [...base.realm.wasiTools, ...extra] } };
}

const directory = tempDirectory('wasi-tools');
const { workspace, root } = await NodeWorkspace.open(
  options(directory, [
    fixtureTool('probe', 'probe.wasm'),
    fixtureTool('probe-large', 'probe-large.wasm'),
    fixtureTool('no-start', 'bare-no-start.wasm'),
    fixtureTool('foreign-import', 'bare-foreign-import.wasm'),
    fixtureTool('wrong-type', 'bare-wrong-type.wasm'),
    fixtureTool('imported-memory', 'bare-imported-memory.wasm'),
  ]),
);
after(() => workspace.terminate());
// A new workspace is empty: the directory the commands run in is made first.
await workspace.exec(request(root, { kind: 'Shell', command: 'mkdir -p /workspace' }), () => undefined);

const shell = (command: string, asked: Asked = {}): Promise<ProcessResult> => workspace.exec(request(root, { kind: 'Shell', command }, asked), () => undefined);
const tool = (name: string, args: readonly string[], stdin = '', asked: Asked = {}): Promise<ProcessResult> =>
  workspace.exec(request(root, { kind: 'Wasi', tool: name, args, stdin }, asked), () => undefined);

/** Runs a command line that must succeed and write nothing to standard error, and gives what it printed. */
async function out(command: string, asked: Asked = {}): Promise<string> {
  const result = await shell(command, asked);
  assert.deepEqual(result.end, { kind: 'Exited', code: 0 }, `"${command}": ${text(result.stderr)}`);
  assert.equal(text(result.stderr), '', command);
  return text(result.stdout);
}

async function write(name: string, content: string): Promise<void> {
  const reply = await workspace.fs({ kind: 'Write', layer: root, path: path(name), content: textPayload(content), mode: 'CreateOrOverwrite', protected: [], guard: { kind: 'Unguarded' } });
  assert.equal(reply.kind, 'Written', `${name} was not written`);
}

async function read(name: string): Promise<string> {
  const reply = await workspace.fs({ kind: 'Read', layer: root, path: path(name), range: { kind: 'Whole' } });
  if (reply.kind !== 'ReadDone') throw new Error(`${name} could not be read: ${reply.kind}`);
  return text(reply.content.bytes);
}

test('7.4: a command that is not built in is a tool of the host, and the shell says which is which', async () => {
  assert.equal(await out('which awk diff sqlite3 cat'), 'awk\ndiff\nsqlite3\ncat\n');
  assert.equal(await out('type awk'), 'awk is a WebAssembly tool of the sandbox\n');
  assert.equal(await out('type cat'), 'cat is a shell builtin\n');
  assert.match(await out('help'), /Tools, each a WebAssembly program[^\n]*\n {2}awk diff foreign-import imported-memory no-start probe probe-large sqlite3 wrong-type\n/);
  const missing = await shell('patch a b');
  assert.deepEqual(missing.end, { kind: 'Exited', code: 127 });
  assert.match(text(missing.stderr), /^patch: command not found/);
  // A file in the workspace is never run because of its name.
  await write('/workspace/mytool', 'not a program');
  for (const name of ['mytool', './mytool']) {
    const ran = await shell(name);
    assert.deepEqual(ran.end, { kind: 'Exited', code: 127 }, name);
    assert.match(text(ran.stderr), /command not found/, name);
  }
});

test('D5: awk reads and writes real files, takes pipes and redirections, and gives its exit status', async () => {
  await write('/workspace/sales.csv', 'region,units\nnorth,12\nsouth,30\nnorth,8\n');
  assert.equal(await out(`awk -F, 'NR > 1 { total[$1] += $2 } END { for (r in total) print r, total[r] }' sales.csv | sort`), 'north 20\nsouth 30\n');
  assert.equal(await out(`cat sales.csv | awk -F, 'NR > 1 { n += $2 } END { printf "%d units in %d rows\\n", n, NR - 1 }'`), '50 units in 3 rows\n');
  assert.equal(await out(`awk -F, 'NR > 1 { print $2 > ($1 ".txt") }' sales.csv && cat north.txt south.txt`), '12\n8\n30\n');
  assert.equal(await read('/workspace/north.txt'), '12\n8\n');
  assert.equal(await out(`awk 'BEGIN { print length("héllo"), toupper("abc"), substr("workspace", 5) }' > made.txt; cat made.txt`), '5 ABC space\n');
  assert.equal(await out(`mkdir -p deep/er && cd deep/er && awk 'BEGIN { print ENVIRON["PWD"]; print "x" > "here.txt" }' && ls`), '/workspace/deep/er\nhere.txt\n');
  assert.equal(await out(`awk 'BEGIN { exit 3 }'; echo "status $?"`), 'status 3\n');
  assert.equal(await out(`N=7 awk 'BEGIN { print ENVIRON["N"] * 6 }'`), '42\n');
  assert.equal(await out(`seq 1 5 | xargs awk 'BEGIN { for (i = 1; i < ARGC; i++) s += ARGV[i]; print s }'`), '15\n');

  const changed = await shell(`awk 'BEGIN { print "new" > "added.txt" }'`);
  assert.deepEqual(changed.changes.map((change) => [change.kind, change.path]), [['Added', '/workspace/added.txt']], 'what a tool wrote is reported as the run\'s changes');
});

test('D5: what WASI 0.1 lacks is an error from the tool, by name, never a pretended success', async () => {
  const system = await shell(`awk 'BEGIN { system("ls") }'`);
  assert.deepEqual(system.end, { kind: 'Exited', code: 2 });
  assert.match(text(system.stderr), /awk: system\(\) is not available: this awk is a WebAssembly module and cannot run commands/);
  const pipe = await shell(`awk 'BEGIN { "date" | getline now; print now }'`);
  assert.deepEqual(pipe.end, { kind: 'Exited', code: 2 });
  assert.match(text(pipe.stderr), /awk: pipes are not available/);
  const dot = await shell(`sqlite3 :memory: '.shell ls'`);
  assert.deepEqual(dot.end, { kind: 'Exited', code: 1 });
  assert.match(text(dot.stderr), /unknown command or invalid arguments: +"shell"/);
});

test('D5: sqlite3 keeps a database in a workspace file across runs', async () => {
  assert.equal(await out(`sqlite3 shop.db "create table item(name text primary key, price real); insert into item values ('tea', 3.5), ('cake', 4.25);"`), '');
  assert.equal(await out(`sqlite3 shop.db 'select count(*), sum(price) from item;'`), '2|7.75\n');
  assert.equal(await out(`sqlite3 -json shop.db 'select * from item order by name;'`), '[{"name":"cake","price":4.25},\n{"name":"tea","price":3.5}]\n');
  const script = ["sqlite3 shop.db <<'SQL'", 'begin;', "insert into item values ('scone', 2);", "update item set price = price * 2 where name = 'tea';", 'commit;', '.mode csv', 'select name, price from item order by price;', 'SQL'].join('\n');
  assert.equal(await out(script), 'scone,2.0\r\ncake,4.25\r\ntea,7.0\r\n');
  assert.match(await out('sqlite3 shop.db .schema'), /^CREATE TABLE item\(name text primary key, price real\);\n$/);
  assert.match(await out('sqlite3 shop.db .dump | grep -c INSERT'), /^3\n$/);
  // A change larger than the page cache of SQLite and of the workspace, in one transaction, then read back.
  assert.equal(await out(`sqlite3 big.db "create table n(v integer, t text); insert into n select value, printf('%0200d', value) from generate_series(1, 20000); select count(*), sum(v), length(max(t)) from n;"`), '20000|200010000|200\n');
  assert.equal(await out('sqlite3 big.db "pragma integrity_check; select count(*) from n where v % 1000 = 0;"'), 'ok\n20\n');
  assert.equal(await out('ls shop.db*'), 'shop.db\n', 'no journal and no lock is left beside the database');
  // The database file is an ordinary workspace file: a failed statement leaves it as it was.
  const failed = await shell(`sqlite3 shop.db "insert into item values ('tea', 1);"`);
  assert.deepEqual(failed.end, { kind: 'Exited', code: 1 });
  assert.match(text(failed.stderr), /UNIQUE constraint failed: item\.name/);
  assert.equal(await out(`sqlite3 shop.db "select price from item where name = 'tea';"`), '7.0\n');
});

test('D5: a tool runs as a program of its own, with its arguments as given and its standard input', async () => {
  const summed = await tool('awk', ['{ s += $1 } END { print s, "it\'s $HOME" }'], '1\n2\n3\n');
  assert.deepEqual(summed.end, { kind: 'Exited', code: 0 }, text(summed.stderr));
  assert.equal(text(summed.stdout), '6 it\'s $HOME\n', 'nothing in an argument is expanded or split');
  const queried = await tool('sqlite3', ['shop.db', 'select name from item order by name limit 1;']);
  assert.equal(text(queried.stdout), 'cake\n');
  const made = await tool('sqlite3', ['sub/new.db', 'create table t(a);'], '', { cwd: '/workspace/deep' });
  assert.deepEqual(made.end, { kind: 'Exited', code: 1 }, 'the directory of a new database must exist');
  const inDeep = await tool('sqlite3', ['er/new.db', 'create table t(a); insert into t values (1);'], '', { cwd: '/workspace/deep' });
  assert.deepEqual(inDeep.end, { kind: 'Exited', code: 0 }, text(inDeep.stderr));
  assert.deepEqual(inDeep.changes.map((change) => [change.kind, change.path]), [['Added', '/workspace/deep/er/new.db']]);
  const unknown = await tool('patch', ['a', 'b']);
  assert.deepEqual(unknown.end, { kind: 'Exited', code: 127 });
  assert.match(text(unknown.stderr), /^patch: no such tool\. The tools are: awk, diff, .*sqlite3/);
});

test('D5: the clock and the random numbers a tool sees come from the seed of the run', async () => {
  const once = await out(`awk 'BEGIN { srand(); print srand() }'; sqlite3 :memory: "select strftime('%s', 'now'), hex(randomblob(8));"`);
  const again = await out(`awk 'BEGIN { srand(); print srand() }'; sqlite3 :memory: "select strftime('%s', 'now'), hex(randomblob(8));"`);
  assert.match(once, /^1700000000\n1700000000\|[0-9A-F]{16}\n$/);
  assert.equal(again, once, 'the same seed gives the same run');
  // Neither shipped tool asks the host for random numbers (sqlite3 falls back to the clock), so the test program does.
  const numbers = await out('probe random');
  assert.equal(await out('probe random'), numbers);
  assert.notEqual(await out('probe random', { random: 43 }), numbers, 'another seed gives other numbers');
});

test('O1: a tool reads and writes only inside the prefixes of its caller', async () => {
  await out('mkdir -p pub/out private && echo open > pub/readme && echo closed > private/secret && sqlite3 private/private.db "create table t(a); insert into t values (1);" && cp private/private.db pub/readonly.db');
  const access: ExecRequest['access'] = { readable: [path('/workspace/pub')], writable: [path('/workspace/pub/out')], protected: [] };
  const limited: Asked = { access, cwd: '/workspace/pub' };

  assert.equal(await out(`awk '{ print "read", $0 }' readme`, limited), 'read open\n');
  for (const hidden of ['../private/secret', '/workspace/private/secret', '../../workspace/private/secret', '/self/manifest.json']) {
    const refused = await shell(`awk '{ print }' ${hidden}`, limited);
    assert.deepEqual(refused.end, { kind: 'Exited', code: 2 }, hidden);
    assert.match(text(refused.stderr), /awk: can't open file/, hidden);
    assert.equal(text(refused.stdout), '', hidden);
  }
  assert.equal(await out('probe ls ..', limited), 'pub/\n', 'a directory on the way shows only what leads somewhere readable');

  const outside = await shell(`awk 'BEGIN { print "x" > "readme2"; close("readme2") }'`, limited);
  assert.deepEqual(outside.end, { kind: 'Exited', code: 2 });
  assert.match(text(outside.stderr), /awk: can't open file readme2/);
  const over = await shell(`awk 'BEGIN { print "x" > "readme" }'`, limited);
  assert.deepEqual(over.end, { kind: 'Exited', code: 2 }, 'a file it may read and not write does not open for writing');
  assert.equal(await out(`awk 'BEGIN { print "kept" > "out/result" }' && cat out/result`, limited), 'kept\n');
  assert.equal(await read('/workspace/pub/readme'), 'open\n');

  // sqlite3: a database outside the write scope can be read and not changed; one outside the read scope is not there.
  assert.equal(await out('sqlite3 readonly.db "select a from t;"', limited), '1\n');
  const changed = await shell('sqlite3 readonly.db "insert into t values (2);"', limited);
  assert.deepEqual(changed.end, { kind: 'Exited', code: 1 });
  assert.match(text(changed.stderr), /readonly database|unable to open/);
  const hiddenDb = await shell('sqlite3 ../private/private.db "select a from t;"', limited);
  assert.deepEqual(hiddenDb.end, { kind: 'Exited', code: 1 });
  assert.match(text(hiddenDb.stderr), /unable to open database/);
  assert.equal(await out('sqlite3 out/mine.db "create table t(a); insert into t values (5); select a from t;"', limited), '5\n');
  assert.equal(await out('sqlite3 private/private.db "select count(*) from t;"'), '1\n', 'the database outside the prefixes is as it was');

  // The same rules hold for a tool run as a program of its own.
  const direct = await tool('awk', ['{ print }', '/workspace/private/secret'], '', limited);
  assert.deepEqual(direct.end, { kind: 'Exited', code: 2 });
  assert.match(text(direct.stderr), /can't open file/);

  // A caller whose working directory it may not see: the tool does not start somewhere else instead.
  const nowhere = await tool('awk', ['BEGIN { print "ran" }'], '', { access, cwd: '/workspace/private' });
  assert.deepEqual(nowhere.end, { kind: 'Exited', code: 126 });
  assert.match(text(nowhere.stderr), /cannot enter the working directory \/workspace\/private/);
  assert.equal(text(nowhere.stdout), '');
});

test('S7: the memory ceiling of the run is the most a tool can grow to, and a tool that starts above it is refused', async () => {
  // awk is told by its allocator and says so itself.
  const hungry = await shell(`awk 'BEGIN { while (1) held[n++] = sprintf("%4000d", n) }'`, { limits: { memoryBytes: count(8 * MIB) } });
  assert.deepEqual(hungry.end, { kind: 'Exited', code: 2 });
  assert.match(text(hungry.stderr), /awk: out of memory/);
  // The same program under a higher ceiling gets further: the ceiling is the run's, not the build's.
  const blocks = async (memoryBytes: number): Promise<number> => {
    const grown = await tool('probe', ['grow'], '', { limits: { memoryBytes: count(memoryBytes) } });
    assert.deepEqual(grown.end, { kind: 'Exited', code: 0 }, text(grown.stderr));
    const said = /^stopped after ([0-9]+) MiB: /.exec(text(grown.stdout));
    assert.ok(said !== null, text(grown.stdout));
    return Number(said[1]);
  };
  const small = await blocks(8 * MIB);
  const large = await blocks(32 * MIB);
  assert.ok(small >= 4 && small <= 8, `${small} blocks of 1 MiB under 8 MiB`);
  assert.ok(large >= 24 && large <= 32, `${large} blocks of 1 MiB under 32 MiB`);

  // 64 MiB to start, 32 MiB allowed: a memory limit, from the shell and directly, and nothing of it ran.
  const viaShell = await shell('echo before; probe-large args; echo after', { limits: { memoryBytes: count(32 * MIB) } });
  assert.deepEqual(viaShell.end, { kind: 'LimitExceeded', limit: 'Memory' });
  assert.equal(text(viaShell.stdout), 'before\n');
  assert.match(text(viaShell.stderr), /probe-large: the module asks for 67108864 bytes of memory to start, over the limit of 33554432/);
  const direct = await tool('probe-large', ['args'], '', { limits: { memoryBytes: count(32 * MIB) } });
  assert.deepEqual(direct.end, { kind: 'LimitExceeded', limit: 'Memory' });
  const allowed = await tool('probe-large', ['exit', '5'], '', { limits: { memoryBytes: count(128 * MIB) } });
  assert.deepEqual(allowed.end, { kind: 'Exited', code: 5 });
});

test('S7: a tool whose output passes the cap is stopped there, long before any time limit', async () => {
  const started = Date.now();
  const flood = await shell(`awk 'BEGIN { while (1) print "all work and no play" }'`, { limits: { outputBytes: count(10_000) } });
  assert.deepEqual(flood.end, { kind: 'LimitExceeded', limit: 'Output' });
  assert.equal(flood.stdout.length, 10_000, 'what fits under the cap is kept');
  const direct = await tool('awk', ['BEGIN { while (1) print "x" > "/dev/stderr" }'], '', { limits: { outputBytes: count(10_000) } });
  assert.deepEqual(direct.end, { kind: 'LimitExceeded', limit: 'Output' });
  assert.equal(direct.stderr.length, 10_000);
  // A pipe is held in memory, so the memory ceiling ends a tool that fills one.
  const piped = await shell(`awk 'BEGIN { while (1) print "all work and no play" }' | head -n 1`, { limits: { memoryBytes: count(4 * MIB) } });
  assert.deepEqual(piped.end, { kind: 'LimitExceeded', limit: 'Memory' });
  assert.ok(Date.now() - started < 15_000, 'each was stopped where it passed its limit, not by the time limit of 20 s');
  assert.equal(await out('echo the realm is the same one'), 'the realm is the same one\n');
});

test('S7: a module that breaks, or that is not a command of this host, ends with a status and the reason', async () => {
  const cases: readonly (readonly [string, number, RegExp])[] = [
    ['probe trap', 134, /^probe: trapped: /],
    ['probe bad-iovec', 134, /^probe: passed fd_write an address outside its memory\n$/],
    ['probe bad-buffer', 134, /^probe: passed fd_write an address outside its memory\n$/],
    ['probe bad-path', 134, /^probe: passed path_open an address outside its memory\n$/],
    ['probe bad-result', 134, /^probe: passed fd_write an address outside its memory\n$/],
    ['probe bad-read', 134, /^probe: passed fd_read an address outside its memory\n$/],
    ['no-start', 126, /^no-start: the module does not export the function _start\n$/],
    ['foreign-import', 126, /^foreign-import: the module imports [a-z_]+\.[a-z_]+, which is not part of wasi_snapshot_preview1\n$/],
    ['wrong-type', 126, /^wrong-type: the module imports [a-z_]+ with the type /],
    ['imported-memory', 126, /^imported-memory: the module's memory cannot be held to a ceiling: /],
  ];
  for (const [command, code, message] of cases) {
    const viaShell = await shell(`${command}; echo "status $?"`);
    assert.deepEqual(viaShell.end, { kind: 'Exited', code: 0 }, command);
    assert.match(text(viaShell.stdout), new RegExp(`status ${code}\n$`), command);
    assert.match(text(viaShell.stderr), message, command);
    const [name = '', ...args] = command.split(' ');
    const direct = await tool(name, args);
    assert.deepEqual(direct.end, { kind: 'Exited', code }, command);
    assert.match(text(direct.stderr), message, command);
  }
  assert.equal(await out('probe exit 0 > /dev/null && echo the realm is the same one'), 'the realm is the same one\n');
});

test('7.1 and S4: a tool that never stops is ended by the hard kill and reported as killed; committed files are all there', async () => {
  await out('sqlite3 kept.db "create table t(a); insert into t values (1), (2), (3);" && echo committed > kept.txt');
  // No output and no file call: nothing the host could stop it at. Only the kill of the realm ends it.
  const started = Date.now();
  const stuck = await shell(`awk 'BEGIN { while (1) n++ }'`, { limits: { wallMs: count(1_500) } });
  const took = Date.now() - started;
  assert.equal(stuck.end.kind, 'Killed', JSON.stringify(stuck.end));
  assert.ok(took >= 1_500, `it had its whole time limit (${took} ms)`);
  assert.equal(await read('/workspace/kept.txt'), 'committed\n');
  assert.equal(await out('sqlite3 kept.db "pragma integrity_check; select sum(a) from t;"'), 'ok\n6\n', 'a fresh realm reopened the same files');

  // The same for a tool run as a program of its own, stopped in the middle of writing a database.
  const writing = await tool('sqlite3', ['kept.db', 'with recursive c(x) as (select 1 union all select x + 1 from c) insert into t select x from c;'], '', { limits: { wallMs: count(1_500) } });
  assert.equal(writing.end.kind, 'Killed', JSON.stringify(writing.end));
  assert.equal(await out('sqlite3 kept.db "pragma integrity_check; select count(*), sum(a) from t;"'), 'ok\n3|6\n', 'nothing of the killed run was committed, and nothing committed before it was lost');
  assert.equal(await out('ls kept.db*'), 'kept.db\n');
});

test('S8: a realm does not start with a tool binary that is not the pinned one', async () => {
  const other = tempDirectory('wasi-tools-pin');
  const awk = wasiToolPins.find((pin) => pin.name === 'awk');
  assert.ok(awk !== undefined);
  // The probe's bytes under awk's name and awk's pinned hash.
  const base = workspaceOptions(other, '');
  const swapped: NodeWorkspaceOptions = { ...base, log: observer(silentTelemetry, 'realm', Date.now), realm: { ...base.realm, wasiTools: [{ name: 'awk', wasm: fixture('probe.wasm'), sha256: awk.sha256 }] } };
  await assert.rejects(NodeWorkspace.open(swapped), /the tool awk is not the pinned binary: expected sha256 [0-9a-f]{64}, found [0-9a-f]{64}/);
});

test('S8: each shipped tool is the binary its pin and its recipe name', () => {
  const pins: unknown = JSON.parse(readFileSync(join(repoRoot, 'packages/sandbox/wasm-tools/pins.json'), 'utf8'));
  assert.deepEqual(wasiToolPins.map((pin) => pin.name), ['awk', 'diff', 'sqlite3']);
  for (const pin of wasiToolPins) {
    const actual = sha256Hex(readFileSync(join(repoRoot, `packages/sandbox/wasm-tools/dist/${pin.name}.wasm`)));
    assert.equal(actual, pin.sha256, pin.name);
    assert.equal(readFileSync(join(repoRoot, `packages/sandbox/wasm-tools/dist/${pin.name}.wasm.sha256`), 'utf8'), `${actual}  ${pin.name}.wasm\n`);
    assert.ok(typeof pins === 'object' && pins !== null && 'wasi' in pins);
    const recorded = JSON.stringify(pins.wasi);
    assert.ok(recorded.includes(`"file":"dist/${pin.name}.wasm","sha256":"${actual}"`), `pins.json records ${pin.name}.wasm`);
  }
});
