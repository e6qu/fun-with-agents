// M2 on the browser host (design 14, 7.3): the agent writes, runs and tests
// JavaScript and Python in the realm's Worker on the sandbox origin, with the
// same executors as on Node; installs numpy, and scipy with the compiled
// libraries it carries, from wheels that came through the relay; installs a
// pure-Python wheel from a package index and a checkout as editable; and a
// program that was running when the page was reloaded resumes by replay.
//
// Chromium, Firefox or WebKit (FWA_BROWSER), driven by Playwright. The model is scripted, and the network
// beyond the relay is a function of this file that knows the wheels named below and a stand-in package index
// with one project.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { call, reply, say } from '@fwa/evals';
import { writeStoredZip } from '@fwa/python';
import { largeStorageSkip } from './engine.ts';
import { agentWorker, logWhen, send, settled, shown, startHost, stops, toolResults } from './support.ts';
import type { LoggedEvent } from './support.ts';
import type { TestHooks } from './web/hooks.ts';

const BASE = 'https://cdn.jsdelivr.net/pyodide/v314.0.8/full/';
const WHEEL = 'numpy-2.4.6-cp314-cp314-pyemscripten_2026_0_wasm32.whl';
const SCIPY = 'scipy-1.18.0-cp314-cp314-pyemscripten_2026_0_wasm32.whl';
const OPENBLAS = 'libopenblas-0.3.31.zip';
const CACHE = process.env['FWA_PYODIDE_WHEEL_CACHE'] ?? '/opt/toolchains/pyodide-cache/v314.0.8';

function cached(name: string): Uint8Array {
  const file = join(CACHE, name);
  if (!existsSync(file)) throw new Error(`The wheel cache is missing ${name}. Fetch it with: bash scripts/fetch-test-wheels.sh`);
  return readFileSync(file);
}

const INDEX = 'https://pypi.org/simple/';
const encoder = new TextEncoder();
/** A pure-Python wheel the stand-in index has, of a project the lock file does not. */
const TINYDEP = writeStoredZip([
  { name: 'tinydep/__init__.py', content: encoder.encode('VALUE = 12\n') },
  { name: 'tinydep-1.2.dist-info/METADATA', content: encoder.encode('Metadata-Version: 2.1\nName: tinydep\nVersion: 1.2\n') },
  { name: 'tinydep-1.2.dist-info/WHEEL', content: encoder.encode('Wheel-Version: 1.0\nRoot-Is-Purelib: true\nTag: py3-none-any\n') },
  { name: 'tinydep-1.2.dist-info/RECORD', content: encoder.encode('') },
]);
const TINYDEP_SHA256 = createHash('sha256').update(TINYDEP).digest('hex');
const TINYDEP_URL = `https://files.pythonhosted.org/packages/${TINYDEP_SHA256.slice(0, 2)}/tinydep/tinydep-1.2-py3-none-any.whl`;

/** The network beyond the relay. It knows three wheels and the stand-in index, and notes everything it is asked for. */
const asked: string[] = [];
const upstream: typeof fetch = async (input, init) => {
  const request = new Request(input, init);
  asked.push(`${request.method} ${request.url}`);
  if (request.url === `${INDEX}tinydep/`) {
    const page = { meta: { 'api-version': '1.1' }, name: 'tinydep', files: [{ filename: 'tinydep-1.2-py3-none-any.whl', url: TINYDEP_URL, hashes: { sha256: TINYDEP_SHA256 }, 'requires-python': null, yanked: false }] };
    return new Response(JSON.stringify(page), { status: 200, headers: { 'content-type': 'application/vnd.pypi.simple.v1+json' } });
  }
  if (request.url === TINYDEP_URL) return new Response(new Uint8Array(TINYDEP), { status: 200 });
  const name = [WHEEL, SCIPY, OPENBLAS].find((wheel) => request.url === `${BASE}${wheel}`);
  if (name === undefined) return new Response('not found', { status: 404 });
  return new Response(new Uint8Array(cached(name)), { status: 200, headers: { 'content-type': 'application/zip' } });
};

const host = await startHost({ access: 'relay', decisions: { kind: 'Off' }, agent: 'scripted', provider: 'anthropic', configure: () => undefined, upstream });
after(() => host.close());
const page = await host.open();

const requestCount = (): Promise<number> => agentWorker(page).evaluate(() => (globalThis as unknown as { fwaTest: TestHooks }).fwaTest.requestCount());
let turns = 0;

/** Sends a script and waits for the turn it starts to end. Returns the log, and the number of the script's first request. */
async function run(script: readonly object[], timeoutMs = 120_000): Promise<{ readonly log: LoggedEvent[]; readonly first: number }> {
  const first = await requestCount();
  await send(page, JSON.stringify(script));
  turns += 1;
  const log = await settled(page, turns, timeoutMs);
  assert.equal(stops(log).at(-1), 'Completed');
  return { log, first };
}

const ref = (event: LoggedEvent): { readonly kind: string; readonly index?: number } => event['ref'] as { kind: string; index?: number };

test('M2 on the browser: the agent writes, runs and tests JavaScript; calls from code go through the same policy path', { timeout: 180_000 }, async () => {
  // TypeScript: the realm removes the types before QuickJS runs it.
  const program = [
    'const add = (a: number, b: number): number => a + b;',
    'await tools.write_file({ path: "data.json", content: JSON.stringify({ n: [1, 2, 3] }) });',
    'const denied = await tools.write_file({ path: "/self/x", content: "no" });',
    'const listing = await tools.list_dir({ path: "." });',
    'return { sum: add(2, 3), denied: denied.kind, entries: listing.entries.map((e: { path: string }) => e.path) };',
  ].join('\n');
  const check = ['const listing = await tools.list_dir({ path: "." });', 'if (listing.entries.length !== 2) throw new Error("expected 2 entries, got " + listing.entries.length);', 'return "passed";'].join('\n');
  const { log, first } = await run([
    reply(call('j1', 'run_code', { code: program })),
    reply(call('j2', 'run_code', { code: check })),
    reply(call('j3', 'shell', { command: 'mkdir -p src && printf "alpha\\nbeta\\nalpha\\n" > src/words.txt && sort src/words.txt | uniq -c | sort -rn | head -n 1' })),
    reply(say('Done.')),
  ]);
  assert.equal((await toolResults(page, first + 1))[0], 'Ok: returned: {"sum":5,"denied":"Denied","entries":["/workspace/data.json"]}');
  assert.match((await toolResults(page, first + 2))[1] ?? '', /^Error: .*expected 2 entries, got 1/s, 'a failing test is reported to the model as a failure');
  assert.equal((await toolResults(page, first + 3))[2], 'Ok: stdout:\n      2 alpha\n');
  // Every call made from code is logged with its caller, like a direct call (T3, 8.1).
  assert.equal(log.filter((event) => event.kind === 'tool_call' && ref(event).kind === 'Code').length, 3, 'the allowed calls were issued; the denied one never was');
  assert.equal(log.filter((event) => event.kind === 'policy_denied' && ref(event).kind === 'Code').length, 1);
});

test("D5 on the browser: awk and sqlite3 run in the realm's Worker, directly and from the shell, on the workspace's files", { timeout: 180_000 }, async () => {
  const { first } = await run([
    reply(call('w1', 'write_file', { path: 'sales.csv', content: 'north,3\nsouth,4\nnorth,5\n' })),
    // Without the shell: the awk program reaches the tool exactly as given.
    reply(call('w2', 'run_command', { command: 'awk', args: ['-F,', '{ sum[$1] += $2 } END { print sum["north"], sum["south"] }', 'sales.csv'] })),
    // The database is a file in the workspace, there for the next run.
    reply(call('w3', 'run_command', { command: 'sqlite3', args: ['sales.db', "create table t(region, n); insert into t values ('north', 8), ('south', 4);"] })),
    reply(call('w4', 'shell', { command: 'sqlite3 sales.db "select region from t order by n desc" | awk \'NR == 1 { print "top " $1 }\'' })),
    reply(call('w5', 'run_command', { command: 'cc', args: [] })),
    reply(say('Done.')),
  ]);
  assert.equal((await toolResults(page, first + 2))[1], 'Ok: stdout:\n8 4\n');
  assert.equal((await toolResults(page, first + 4))[3], 'Ok: stdout:\ntop north\n');
  // P7: a command this host does not have is refused by name, with the ones it has.
  assert.match((await toolResults(page, first + 5))[4] ?? '', /cc.*awk, diff, sqlite3/s);
});

test("30.3 on the browser: typecheck runs the compiler in the realm's Worker, with its library files, and returns the diagnostics as data", { timeout: 240_000 }, async () => {
  const { first } = await run(
    [
      reply(
        call('t1', 'write_file', { path: 'typed-bad.ts', content: 'export const x: number = "no";\nexport const n: string[] = [1, 2].map((v) => v.toFixed());\n' }),
        call('t2', 'write_file', { path: 'typed-good.ts', content: 'export const s: ReadonlyMap<string, number> = new Map([["a", 1]]);\n' }),
      ),
      reply(call('t3', 'typecheck', { files: ['typed-bad.ts'] })),
      reply(call('t4', 'typecheck', { files: ['typed-good.ts'] })),
      reply(say('Done.')),
    ],
    200_000,
  );
  const answer = (result: string | undefined): unknown => JSON.parse((result ?? '').replace(/^Ok: /, '')) as unknown;
  // The second line uses `Array.prototype.map` and `Number.prototype.toFixed` of the library files: they were found.
  assert.deepEqual(answer((await toolResults(page, first + 2))[2]), {
    passed: false,
    files: 1,
    errors: 1,
    total: 1,
    diagnostics: [{ file: '/workspace/typed-bad.ts', line: 1, column: 14, code: 2322, category: 'Error', message: "Type 'string' is not assignable to type 'number'." }],
  });
  assert.deepEqual(answer((await toolResults(page, first + 3))[3]), { passed: true, files: 1, errors: 0, total: 0, diagnostics: [] });
});

test('M2 on the browser: the agent writes, runs and tests Python',{ timeout: 180_000 }, async () => {
  const tests = [
    'import sys, unittest',
    'sys.path.insert(0, "/workspace")',
    'import calc',
    'class CalcTest(unittest.TestCase):',
    '    def test_mean(self):',
    '        self.assertEqual(calc.mean([1, 2, 3]), 2)',
    '    def test_empty(self):',
    '        with self.assertRaises(ValueError):',
    '            calc.mean([])',
    'result = unittest.TextTestRunner(stream=sys.stdout, verbosity=0).run(unittest.defaultTestLoader.loadTestsFromTestCase(CalcTest))',
    'print("tests", result.testsRun, "ok", result.wasSuccessful())',
    'open("/workspace/report.txt", "w").write(sys.version.split()[0])',
  ].join('\n');
  const { first } = await run([
    reply(call('p1', 'write_file', { path: 'calc.py', content: 'def mean(values):\n    if not values:\n        raise ValueError("no values")\n    return sum(values) / len(values)\n' })),
    reply(call('p2', 'run_python', { code: tests })),
    reply(call('p3', 'read_file', { path: 'report.txt' })),
    reply(say('Done.')),
  ]);
  assert.match((await toolResults(page, first + 2))[1] ?? '', /tests 2 ok True\n$/);
  assert.equal((await toolResults(page, first + 3))[2], 'Ok: 3.14.2', 'a file the Python program wrote is in the workspace');
});

test('M2, S10 on the browser: numpy is installed from a wheel fetched through the relay, and used from Python', { timeout: 300_000 }, async () => {
  const { log, first } = await run(
    [
      reply(call('i1', 'install', { packages: ['numpy'] })),
      reply(call('i2', 'run_python', { code: 'import numpy\nprint(numpy.arange(10).sum(), numpy.linalg.det(numpy.eye(3)))' })),
      reply(call('i3', 'install', { packages: ['NumPy'] })),
      reply(say('Done.')),
    ],
    240_000,
  );
  assert.equal((await toolResults(page, first + 1))[0], 'Ok: numpy 2.4.6: installed');
  assert.equal((await toolResults(page, first + 2))[1], 'Ok: stdout:\n45 1.0\n');
  assert.equal((await toolResults(page, first + 3))[2], 'Ok: numpy 2.4.6: already installed');
  assert.deepEqual(asked, [`GET ${BASE}${WHEEL}`], 'one download, and it left from the relay: the browser reached nothing but the relay');
  // The relay decided and sent the request; its record is an event of the agent's own log (E8).
  const records = log.filter((event) => event.kind === 'egress_request').map((event) => event['record'] as { rule: unknown; host: string; disposition: { kind: string } });
  assert.deepEqual(records.map((record) => [record.host, record.rule]), [['cdn.jsdelivr.net', { kind: 'Matched', id: 'python-wheels' }]]);
});

test("M2, S10 on the browser: scipy is installed through the relay, and its compiled modules load the OpenBLAS its wheel carries in the realm's Worker", { timeout: 300_000, skip: largeStorageSkip }, async () => {
  // numpy is installed already, by the test above.
  const program = [
    'import numpy as np, scipy.linalg',
    'a = np.array([[3.0, 1.0], [1.0, 2.0]])',
    'print([round(v, 9) for v in scipy.linalg.solve(a, np.array([9.0, 8.0])).tolist()])',
    'print(np.allclose(scipy.linalg.inv(a) @ a, np.eye(2)), round(float(scipy.linalg.det(a)), 9))',
  ].join('\n');
  const before = asked.length;
  const { first } = await run([reply(call('s1', 'install', { packages: ['scipy'] })), reply(call('s2', 'run_python', { code: program })), reply(say('Done.'))], 240_000);
  assert.equal((await toolResults(page, first + 1))[0], 'Ok: numpy 2.4.6: already installed\nscipy 1.18.0: installed');
  assert.equal((await toolResults(page, first + 2))[1], 'Ok: stdout:\n[2.0, 3.0]\nTrue 5.0\n');
  assert.deepEqual(asked.slice(before), [`GET ${BASE}${SCIPY}`]);
});

test("S10 on the browser: a wheel the lock file marks as a shared library is installed, and the realm's linker finds it by name", { timeout: 180_000, skip: largeStorageSkip }, async () => {
  const program = ['import ctypes', 'lib = ctypes.CDLL("libopenblas.so")', 'lib.cblas_ddot.restype = ctypes.c_double', 'x = (ctypes.c_double * 3)(1, 2, 3)', 'print(lib.cblas_ddot(3, x, 1, x, 1))'].join('\n');
  const before = asked.length;
  const { first } = await run([reply(call('l1', 'install', { packages: ['libopenblas'] })), reply(call('l2', 'run_python', { code: program })), reply(say('Done.'))]);
  assert.equal((await toolResults(page, first + 1))[0], 'Ok: libopenblas 0.3.31: installed');
  assert.equal((await toolResults(page, first + 2))[1], 'Ok: stdout:\n14.0\n');
  assert.deepEqual(asked.slice(before), [`GET ${BASE}${OPENBLAS}`]);
});

test('S10 on the browser: a pure-Python wheel comes from the package index through the relay, and a checkout is installed as editable', { timeout: 180_000 }, async () => {
  const before = asked.length;
  const pyproject = '[project]\nname = "demo-pkg"\nversion = "0.3"\ndependencies = ["tinydep>=1"]\n';
  const { log, first } = await run([
    reply(call('x1', 'shell', { command: 'mkdir -p demo/src/demo_pkg' })),
    reply(call('x2', 'write_file', { path: 'demo/pyproject.toml', content: pyproject })),
    reply(call('x3', 'write_file', { path: 'demo/src/demo_pkg/__init__.py', content: 'from tinydep import VALUE\n' })),
    reply(call('x4', 'install', { editable: ['demo'] })),
    reply(call('x5', 'run_python', { code: 'import demo_pkg, importlib.metadata as m\nprint(demo_pkg.VALUE, m.version("demo-pkg"))' })),
    reply(say('Done.')),
  ]);
  assert.equal(
    (await toolResults(page, first + 4))[3],
    `Ok: tinydep 1.2: installed from the package index (tinydep-1.2-py3-none-any.whl, sha256 ${TINYDEP_SHA256})\ndemo-pkg 0.3: installed as editable from /workspace/demo, /workspace/demo/src on sys.path`,
  );
  assert.equal((await toolResults(page, first + 5))[4], 'Ok: stdout:\n12 0.3\n');
  assert.deepEqual(asked.slice(before), [`GET ${INDEX}tinydep/`, `GET ${TINYDEP_URL}`], 'the index and its file host were reached from the relay');
  const records = log.filter((event) => event.kind === 'egress_request').map((event) => event['record'] as { rule: unknown; host: string });
  assert.deepEqual(records.slice(-2).map((record) => [record.host, record.rule]), [
    ['pypi.org', { kind: 'Matched', id: 'python-index' }],
    ['files.pythonhosted.org', { kind: 'Matched', id: 'python-index-files' }],
  ]);
});

test('24.4 on the browser: a request the rules do not allow is denied by the relay, and the denial is an event of the agent', { timeout: 180_000 }, async () => {
  const before = asked.length;
  const { log, first } = await run([reply(call('d1', 'web_fetch', { url: 'https://example.org/anything' })), reply(say('It was denied.'))]);
  assert.match((await toolResults(page, first + 1))[0] ?? '', /^Error: .*no egress rule/s);
  assert.equal(asked.length, before, 'nothing was sent');
  const record = log.filter((event) => event.kind === 'egress_request').at(-1)?.['record'] as { host: string; rule: unknown; disposition: { kind: string; denial?: { kind: string } } };
  assert.equal(record.host, 'example.org');
  assert.deepEqual(record.rule, { kind: 'NoRule' });
  assert.equal(record.disposition.kind, 'Denied');
  assert.equal(record.disposition.denial?.kind, 'NoRule');
});

test('M2, T6 on the browser: a program that was running when the page was reloaded resumes by replay, without repeating applied effects', { timeout: 300_000, skip: largeStorageSkip }, async () => {
  const program = [
    'await tools.write_file({ path: "first.txt", content: "one" });',
    // Long enough for the page to be reloaded while it runs.
    'let spin = 0; for (let i = 0; i < 40000000; i++) spin += i % 7;',
    'const seen = await tools.list_dir({ path: "." });',
    'await tools.write_file({ path: "second.txt", content: "first.txt seen: " + seen.entries.some((e) => e.path.endsWith("/first.txt")) });',
    'return "finished";',
  ].join('\n');
  await send(page, JSON.stringify([reply(call('t1', 'run_code', { code: program })), reply(call('t2', 'read_file', { path: 'second.txt' })), reply(say('All done.'))]));
  turns += 1;
  // The first write's result is committed, and the program is in its loop.
  const firstWrite = (event: LoggedEvent): boolean => ref(event).kind === 'Code' && ref(event).index === 0;
  const inTurn = (log: readonly LoggedEvent[]): LoggedEvent[] => log.slice(log.findLastIndex((event) => event.kind === 'user_message'));
  await logWhen(page, 'the first write from the program', (log) => inTurn(log).some((event) => event.kind === 'tool_result' && firstWrite(event)));
  await page.reload();
  await shown(page, host.console);

  const log = inTurn(await settled(page, turns, 240_000));
  assert.equal(stops(log).at(-1), 'Completed');
  assert.equal(log.filter((event) => event.kind === 'tool_call' && firstWrite(event)).length, 1, 'the first write was applied once and not repeated on replay');
  assert.ok(log.some((event) => event.kind === 'process_killed'), 'the lost process is on record');
  const results = await toolResults(page, (await requestCount()) - 1);
  assert.equal(results[0], 'Ok: returned: "finished"');
  assert.equal(results[1], 'Ok: first.txt seen: true');
});
