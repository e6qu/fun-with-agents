import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { countingSyncFs, createDiskSyncFs } from './support/disk-syncfs.ts';
import { emptyTrees, run, temporaryDirectory, text } from './support/harness.ts';
import { PYODIDE_MARKERS } from '../src/index.ts';
import { describeThrown } from '../src/runtime/describe.ts';

test('hello world: stdout is captured and the program exits with 0', async (t) => {
  const trees = emptyTrees(t);
  const result = await run({ ...trees, code: 'import sys\nprint("hello, world")\nprint("to stderr", file=sys.stderr)' });
  assert.deepEqual(result.end, { kind: 'Exited', code: 0 });
  assert.equal(text(result.stdout), 'hello, world\n');
  assert.equal(text(result.stderr), 'to stderr\n');
  assert.ok(result.usage.memoryBytes > 0);
  assert.ok(result.usage.totalMs >= result.usage.startMs);
});

test('output is bytes, not text: non-UTF-8 output arrives unchanged', async (t) => {
  const trees = emptyTrees(t);
  const result = await run({ ...trees, code: 'import sys\nsys.stdout.buffer.write(bytes([0, 255, 128, 10]))\nprint("é")' });
  assert.deepEqual(result.end, { kind: 'Exited', code: 0 });
  assert.deepEqual([...result.stdout], [0, 255, 128, 10, 0xc3, 0xa9, 10]);
});

test('an uncaught exception exits with 1 and its traceback is on stderr', async (t) => {
  const trees = emptyTrees(t);
  const result = await run({ ...trees, code: 'print("before")\ndef fail():\n    raise ValueError("boom")\nfail()\nprint("after")' });
  assert.deepEqual(result.end, { kind: 'Exited', code: 1 });
  assert.equal(text(result.stdout), 'before\n');
  const stderr = text(result.stderr);
  assert.match(stderr, /^Traceback \(most recent call last\):\n {2}File "<python>", line 4, in <module>\n {4}fail\(\)/);
  assert.match(stderr, /File "<python>", line 3, in fail\n {4}raise ValueError\("boom"\)/);
  assert.match(stderr, /ValueError: boom\n$/);
  assert.doesNotMatch(stderr, /__fwa_run/);
});

test('a syntax error is reported the same way', async (t) => {
  const trees = emptyTrees(t);
  const result = await run({ ...trees, code: 'print("never")\ndef broken(:\n    pass' });
  assert.deepEqual(result.end, { kind: 'Exited', code: 1 });
  assert.equal(text(result.stdout), '');
  assert.match(text(result.stderr), /File "<python>", line 2\n {4}def broken\(:\n.*\nSyntaxError: invalid syntax\n$/s);
});

test('sys.exit sets the exit code', async (t) => {
  const trees = emptyTrees(t);
  assert.deepEqual((await run({ ...trees, code: 'import sys\nsys.exit(3)' })).end, { kind: 'Exited', code: 3 });
  assert.deepEqual((await run({ ...trees, code: 'raise SystemExit' })).end, { kind: 'Exited', code: 0 });
  const message = await run({ ...trees, code: 'import sys\nprint("partial")\nsys.exit("it went wrong")' });
  assert.deepEqual(message.end, { kind: 'Exited', code: 1 });
  assert.equal(text(message.stdout), 'partial\n');
  assert.equal(text(message.stderr), 'it went wrong\n');
});

test('os._exit ends the interpreter with that status and leaves the host process alone', async (t) => {
  const trees = emptyTrees(t);
  const hostExitCode = process.exitCode;
  const result = await run({ ...trees, code: 'import os\nprint("before", flush=True)\nos._exit(7)\nprint("after")' });
  assert.deepEqual(result.end, { kind: 'Exited', code: 7 });
  assert.equal(text(result.stdout), 'before\n');
  assert.equal(process.exitCode, hostExitCode);
});

test('an interpreter that aborts is a crash, and the next run is unaffected', async (t) => {
  const trees = emptyTrees(t);
  // Pyodide reports the abort on the host's console as a fatal error; that is expected here.
  const aborted = await run({ ...trees, code: 'import os\nos.abort()' });
  assert.equal(aborted.end.kind, 'Crashed');
  const next = await run({ ...trees, code: 'print("fine")' });
  assert.deepEqual(next.end, { kind: 'Exited', code: 0 });
  assert.equal(text(next.stdout), 'fine\n');
});

test('there is no standard input, and the js module is an empty object', async (t) => {
  const trees = emptyTrees(t);
  const input = await run({ ...trees, code: 'input()' });
  assert.deepEqual(input.end, { kind: 'Exited', code: 1 });
  assert.match(text(input.stderr), /EOFError/);

  const bridge = await run({
    ...trees,
    code: 'import js\nprint(sorted(name for name in ("process", "globalThis", "fetch", "require", "Object") if hasattr(js, name)))',
  });
  assert.deepEqual(bridge.end, { kind: 'Exited', code: 0 });
  assert.equal(text(bridge.stdout), '[]\n');
});

test('every run is a fresh interpreter: nothing but files carries over', async (t) => {
  const trees = emptyTrees(t);
  const first = await run({
    ...trees,
    code: [
      'import builtins, os, sys',
      'builtins.leaked = 1',
      'sys.modules["leaked_module"] = sys',
      'os.environ["LEAKED"] = "1"',
      'import json; json.leaked = True',
      'open("kept.txt", "w").write("only this")',
      'print(sys.version_info[:2])',
    ].join('\n'),
  });
  assert.deepEqual(first.end, { kind: 'Exited', code: 0 });
  assert.equal(text(first.stdout), '(3, 14)\n');

  const second = await run({
    ...trees,
    code: [
      'import builtins, json, os, sys',
      'print(hasattr(builtins, "leaked"), "leaked_module" in sys.modules, "LEAKED" in os.environ, hasattr(json, "leaked"))',
      'print(open("kept.txt").read())',
    ].join('\n'),
  });
  assert.deepEqual(second.end, { kind: 'Exited', code: 0 });
  assert.equal(text(second.stdout), 'False False False False\nonly this\n');
});

test('two interpreters alive at once do not see each other', async (t) => {
  const left = emptyTrees(t);
  const right = emptyTrees(t);
  const program = (name: string): string => `import builtins\nbuiltins.who = "${name}"\nopen("who.txt", "w").write(builtins.who)\nprint(builtins.who)`;
  const [a, b] = await Promise.all([run({ ...left, code: program('left') }), run({ ...right, code: program('right') })]);
  assert.equal(text(a.stdout), 'left\n');
  assert.equal(text(b.stdout), 'right\n');
  assert.equal(readFileSync(join(left.workspaceDirectory, 'who.txt'), 'utf8'), 'left');
  assert.equal(readFileSync(join(right.workspaceDirectory, 'who.txt'), 'utf8'), 'right');
});

test('the working directory is the given path inside the workspace', async (t) => {
  const trees = emptyTrees(t);
  mkdirSync(join(trees.workspaceDirectory, 'project/src'), { recursive: true });
  writeFileSync(join(trees.workspaceDirectory, 'project/src/helper.py'), 'ANSWER = 42\n');
  const result = await run({
    ...trees,
    cwd: '/project/src',
    code: 'import os, helper\nprint(os.getcwd(), helper.ANSWER, os.environ["HOME"])\nopen("out.txt", "w").write("x")',
  });
  assert.deepEqual(result.end, { kind: 'Exited', code: 0 }, text(result.stderr));
  assert.equal(text(result.stdout), '/workspace/project/src 42 /workspace\n');
  assert.equal(readFileSync(join(trees.workspaceDirectory, 'project/src/out.txt'), 'utf8'), 'x');

  const missing = await run({ ...trees, cwd: '/no/such/place', code: 'print("never")' });
  assert.deepEqual(missing.end, { kind: 'Exited', code: 1 });
  assert.match(text(missing.stderr), /FileNotFoundError/);
  assert.equal(text(missing.stdout), '');
});

test('both trees are committed when a run ends, however it ends', async (t) => {
  const workspace = countingSyncFs(createDiskSyncFs(temporaryDirectory(t, 'workspace')).fs);
  const sitePackages = countingSyncFs(createDiskSyncFs(temporaryDirectory(t, 'site-packages')).fs);
  await run({ workspace: workspace.fs, sitePackages: sitePackages.fs, code: 'print(1)' });
  assert.equal(workspace.tally().calls.commit, 1);
  assert.equal(sitePackages.tally().calls.commit, 1);
  await run({ workspace: workspace.fs, sitePackages: sitePackages.fs, code: 'raise RuntimeError' });
  await run({ workspace: workspace.fs, sitePackages: sitePackages.fs, code: 'while True: pass', wallMs: 1 });
  assert.equal(workspace.tally().calls.commit, 3);
  assert.equal(sitePackages.tally().calls.commit, 3);
});

test('a tree that cannot be mounted is a crash with a reason, not a program result', async (t) => {
  const trees = emptyTrees(t);
  const gone = createDiskSyncFs(join(trees.workspaceDirectory, 'does-not-exist')).fs;
  const result = await run({ workspace: gone, sitePackages: trees.sitePackages, code: 'print("never")' });
  assert.equal(result.end.kind, 'Crashed');
  assert.ok(result.end.kind === 'Crashed');
  assert.match(result.end.detail, /the root of the SyncFs is missing/);
  assert.equal(text(result.stdout), '');
});

test('a program run with a host function exchanges text with it; one run without has no such name', async (t) => {
  const trees = emptyTrees(t);
  const heard: string[] = [];
  const result = await run({
    ...trees,
    code: 'reply = __fwa_host__("first")\nprint(__fwa_host__(reply + " and more"))',
    hostCall: (message) => {
      heard.push(message);
      return `heard ${message}`;
    },
  });
  assert.deepEqual(result.end, { kind: 'Exited', code: 0 });
  assert.deepEqual(heard, ['first', 'heard first and more']);
  assert.equal(text(result.stdout), 'heard heard first and more\n');

  const without = await run({ ...trees, code: 'print(__fwa_host__("anything"))' });
  assert.deepEqual(without.end, { kind: 'Exited', code: 1 });
  assert.match(text(without.stderr), /NameError: name '__fwa_host__' is not defined/);
});

test('S10: the marker environment install evaluates requirements in is the one the interpreter reports', async (t) => {
  const trees = emptyTrees(t);
  // PEP 508's definitions of the variables, as packaging.markers.default_environment computes them.
  const code = [
    'import json, os, platform, sys',
    'v = sys.implementation.version',
    'iv = f"{v.major}.{v.minor}.{v.micro}" + ("" if v.releaselevel == "final" else v.releaselevel[0] + str(v.serial))',
    'print(json.dumps({',
    '  "implementation_name": sys.implementation.name, "implementation_version": iv,',
    '  "os_name": os.name, "platform_machine": platform.machine(), "platform_release": platform.release(),',
    '  "platform_system": platform.system(), "platform_version": platform.version(),',
    '  "python_full_version": platform.python_version(), "platform_python_implementation": platform.python_implementation(),',
    '  "python_version": ".".join(platform.python_version_tuple()[:2]), "sys_platform": sys.platform,',
    '}, sort_keys=True))',
  ].join('\n');
  const result = await run({ ...trees, code });
  assert.deepEqual(result.end, { kind: 'Exited', code: 0 }, text(result.stderr));
  const reported: unknown = JSON.parse(text(result.stdout));
  assert.deepEqual(reported, { ...PYODIDE_MARKERS });
});

test('a crash is reported with what was thrown, also when that is not an Error, as Emscripten file system errors are not', () => {
  // The shape of Emscripten's FS.ErrnoError: a class of its own with a name and an errno.
  class ErrnoError {
    readonly name = 'ErrnoError';
    readonly errno: number;
    constructor(errno: number) {
      this.errno = errno;
    }
  }
  assert.equal(describeThrown(new ErrnoError(44)), 'ErrnoError {name: ErrnoError, errno: 44}');
  assert.equal(describeThrown({ status: 7, nested: { a: 1 } }), 'an object {status: 7, nested: an object}');
  assert.equal(describeThrown({}), 'an object with no fields');
  assert.equal(describeThrown(new RangeError('too far')), 'RangeError: too far');
  assert.equal(describeThrown('text'), 'text');
  assert.equal(describeThrown(Object.create(null)), 'an object with no fields');
  assert.equal(describeThrown('x'.repeat(3000)).length, 2001);
});

test('there is no event loop: what asyncio would run after the program has ended is refused', async (t) => {
  const trees = emptyTrees(t);
  const result = await run({ ...trees, code: 'import asyncio\nasyncio.get_event_loop().call_soon(print, "later")' });
  assert.deepEqual(result.end, { kind: 'Exited', code: 1 });
  assert.equal(text(result.stdout), '');
  assert.match(text(result.stderr), /RuntimeError: the sandbox runs no event loop: asyncio's callbacks would run after the program has ended\n$/);
});

test('no event loop is running while the program runs, as under python file.py', async (t) => {
  const trees = emptyTrees(t);
  const result = await run({ ...trees, code: 'import asyncio\ntry:\n    asyncio.get_running_loop()\nexcept RuntimeError as error:\n    print(error)' });
  assert.deepEqual(result.end, { kind: 'Exited', code: 0 });
  assert.equal(text(result.stdout), 'no running event loop\n');
});
