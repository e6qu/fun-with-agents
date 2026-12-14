// Assumption V8: a deadline and a memory ceiling given to Pyodide from its own
// thread, with no SharedArrayBuffer and no second thread. Plus the output cap.
//
// These tests run in this one thread. If the deadline did not work, the busy
// loop below would never return and the test run would hang: there is no
// watchdog here to rescue it, which is the point.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { emptyTrees, MIB, run, text, workspacePath } from './support/harness.ts';

/**
 * A time limit the interpreter can start within on this machine: the limit runs
 * from the call, so it includes the start, and the start is slower on a busy
 * machine. Measured, not guessed, so that the program is running when it ends.
 */
async function limitPastStart(t: Parameters<typeof emptyTrees>[0]): Promise<number> {
  const idle = await run({ ...emptyTrees(t), code: 'pass' });
  assert.deepEqual(idle.end, { kind: 'Exited', code: 0 });
  return Math.ceil(3_000 + 3 * idle.usage.startMs);
}

test('V8 deadline: a pure-Python busy loop is stopped and reported as LimitExceeded{Time}', async (t) => {
  const trees = emptyTrees(t);
  const wallMs = await limitPastStart(t);
  const started = performance.now();
  const result = await run({ ...trees, code: 'print("started", flush=True)\nwhile True: pass', wallMs });
  const elapsed = performance.now() - started;
  assert.deepEqual(result.end, { kind: 'LimitExceeded', limit: 'Time' });
  assert.equal(text(result.stdout), 'started\n');
  assert.match(text(result.stderr), /KeyboardInterrupt/);
  // The program was running when the deadline came, and stopped promptly.
  assert.ok(result.usage.startMs < wallMs, `the interpreter took ${result.usage.startMs} ms to start`);
  assert.ok(elapsed >= wallMs, `stopped after ${elapsed} ms, before the deadline`);
  assert.ok(elapsed < wallMs + 1_000, `stopped ${elapsed - wallMs} ms after the deadline`);
});

test('V8 deadline: a program that catches the interrupt is interrupted again', async (t) => {
  const trees = emptyTrees(t);
  const wallMs = await limitPastStart(t);
  const started = performance.now();
  const result = await run({
    ...trees,
    code: ['caught = 0', 'while True:', '    try:', '        while True: pass', '    except KeyboardInterrupt:', '        caught += 1'].join('\n'),
    wallMs,
  });
  assert.deepEqual(result.end, { kind: 'LimitExceeded', limit: 'Time' });
  assert.ok(performance.now() - started < wallMs + 1_000);
});

test('V8 deadline: a program that finishes in time is not touched by it', async (t) => {
  const trees = emptyTrees(t);
  const result = await run({ ...trees, code: 'total = sum(i * i for i in range(200_000))\nprint(total)' });
  assert.deepEqual(result.end, { kind: 'Exited', code: 0 });
  assert.equal(text(result.stdout), '2666646666700000\n');
  assert.equal(text(result.stderr), '');
});

test('V8 memory: an allocation bomb ends as LimitExceeded{Memory} at the ceiling, and the host survives', async (t) => {
  const trees = emptyTrees(t);
  const ceiling = 96 * MIB;
  const result = await run({
    ...trees,
    code: 'x = []\nwhile True: x.append(bytearray(10**7))',
    memoryBytes: ceiling,
  });
  assert.deepEqual(result.end, { kind: 'LimitExceeded', limit: 'Memory' });
  assert.match(text(result.stderr), /MemoryError/);
  // The interpreter's memory grew to the ceiling and not past it.
  assert.ok(result.usage.memoryBytes <= ceiling, `memory reached ${result.usage.memoryBytes}`);
  assert.ok(result.usage.memoryBytes > ceiling - 16 * MIB, `memory only reached ${result.usage.memoryBytes}`);

  // The host is alive and the next run is unaffected.
  const next = await run({ ...trees, code: 'print(len(bytearray(10**7)))', memoryBytes: ceiling });
  assert.deepEqual(next.end, { kind: 'Exited', code: 0 });
  assert.equal(text(next.stdout), '10000000\n');
});

test('V8 memory: many small objects hit the same ceiling, and catching MemoryError does not escape it', async (t) => {
  const trees = emptyTrees(t);
  const ceiling = 64 * MIB;
  const small = await run({ ...trees, code: 'x = []\nwhile True: x.append([0] * 1000)', memoryBytes: ceiling });
  assert.deepEqual(small.end, { kind: 'LimitExceeded', limit: 'Memory' });
  assert.ok(small.usage.memoryBytes <= ceiling);

  const stubborn = await run({
    ...trees,
    code: ['x = []', 'while True:', '    try:', '        x.append(bytearray(10**7))', '    except MemoryError:', '        pass'].join('\n'),
    memoryBytes: ceiling,
  });
  assert.deepEqual(stubborn.end, { kind: 'LimitExceeded', limit: 'Memory' });
  assert.ok(stubborn.usage.memoryBytes <= ceiling);
});

test('V8 memory: a ceiling below what the interpreter needs to start is the same outcome, at once', async (t) => {
  const trees = emptyTrees(t);
  const result = await run({ ...trees, code: 'print("never")', memoryBytes: 16 * MIB });
  assert.deepEqual(result.end, { kind: 'LimitExceeded', limit: 'Memory' });
  assert.equal(text(result.stdout), '');
});

test('V8 memory: a program within the ceiling is not affected by it', async (t) => {
  const trees = emptyTrees(t);
  const result = await run({ ...trees, code: 'x = bytearray(40 * 1024 * 1024)\nprint(len(x))', memoryBytes: 96 * MIB });
  assert.deepEqual(result.end, { kind: 'Exited', code: 0 }, text(result.stderr));
  assert.equal(text(result.stdout), '41943040\n');
  assert.ok(result.usage.memoryBytes > 40 * MIB && result.usage.memoryBytes <= 96 * MIB);
});

test('output cap: more output than allowed ends the run as LimitExceeded{Output}, keeping what fits', async (t) => {
  const trees = emptyTrees(t);
  const cap = 10_000;
  const started = performance.now();
  const result = await run({ ...trees, code: 'while True: print("0123456789" * 10)', outputBytes: cap, wallMs: 60_000 });
  assert.deepEqual(result.end, { kind: 'LimitExceeded', limit: 'Output' });
  assert.equal(result.stdout.length + result.stderr.length, cap);
  assert.ok(text(result.stdout).startsWith(`${'0123456789'.repeat(10)}\n`));
  assert.ok(performance.now() - started < 30_000, 'the run was ended by the cap, not by the deadline');
});

test('output cap: stdout and stderr share the cap, and output exactly at the cap is allowed', async (t) => {
  const trees = emptyTrees(t);
  const exact = await run({
    ...trees,
    code: 'import sys\nsys.stdout.write("a" * 600)\nsys.stderr.write("b" * 400)',
    outputBytes: 1000,
  });
  assert.deepEqual(exact.end, { kind: 'Exited', code: 0 });
  assert.equal(exact.stdout.length, 600);
  assert.equal(exact.stderr.length, 400);

  const over = await run({
    ...trees,
    code: 'import sys\nsys.stdout.write("a" * 600)\nsys.stdout.flush()\nsys.stderr.write("b" * 401)',
    outputBytes: 1000,
  });
  assert.deepEqual(over.end, { kind: 'LimitExceeded', limit: 'Output' });
  assert.equal(text(over.stdout), 'a'.repeat(600));
  assert.equal(text(over.stderr), 'b'.repeat(400));
});

// A kill (7.1): the caller's `stopRequested` is read from the same interrupt check as the deadline. The
// program tells the host, through its host call, when it is in its loop; the host asks for the stop then.

test('7.1 kill: a busy loop is stopped once the caller asks, promptly, and reported as Stopped', { timeout: 60_000 }, async (t) => {
  let askedAt = 0;
  const result = await run({
    ...emptyTrees(t),
    code: 'print("started", flush=True)\n__fwa_host__("looping")\nwhile True: pass',
    hostCall: () => {
      askedAt = performance.now();
      return '';
    },
    stopRequested: () => askedAt > 0,
  });
  const took = performance.now() - askedAt;
  assert.deepEqual(result.end, { kind: 'Stopped' });
  assert.equal(text(result.stdout), 'started\n');
  assert.match(text(result.stderr), /KeyboardInterrupt/);
  assert.ok(took < 1_000, `stopped ${took} ms after it was asked to`);
});

test('7.1: a stop reaches exception reporting and final stream flushing, even at the output cap', async (t) => {
  for (const action of ['raise ValueError("boom")', 'sys.stdout = Slow()']) {
    let asked = false;
    const result = await run({
      ...emptyTrees(t),
      code: `import sys
print("x", flush=True)
class Slow:
    def write(self, text):
        self.flush()
    def flush(self):
        __fwa_host__("stopping")
        for i in range(100000):
            pass
sys.stderr = Slow()
${action}`,
      hostCall: () => {
        asked = true;
        return '';
      },
      stopRequested: () => asked,
      outputBytes: 2,
    });
    assert.ok(asked);
    assert.deepEqual(result.end, { kind: 'Stopped' });
    assert.equal(text(result.stdout), 'x\n');
    assert.equal(result.stderr.length, 0);
  }
});

test('7.1 kill: a program that catches the interrupt is interrupted again', { timeout: 60_000 }, async (t) => {
  let asked = false;
  const result = await run({
    ...emptyTrees(t),
    code: ['__fwa_host__("looping")', 'while True:', '    try:', '        while True: pass', '    except KeyboardInterrupt:', '        pass'].join('\n'),
    hostCall: () => {
      asked = true;
      return '';
    },
    stopRequested: () => asked,
  });
  assert.deepEqual(result.end, { kind: 'Stopped' });
});

test('7.1 kill: a stop asked for while the interpreter starts ends the run before the program runs', { timeout: 60_000 }, async (t) => {
  const trees = emptyTrees(t);
  const result = await run({ ...trees, code: 'open("ran", "w").write("yes")\nprint("ran")', stopRequested: () => true });
  assert.deepEqual(result.end, { kind: 'Stopped' });
  assert.equal(text(result.stdout), '');
  assert.equal(trees.workspace.stat(workspacePath('/ran')).ok, false, 'the program did not run');
});

test('7.1 kill: output past the cap after a kill is still reported as the output limit', { timeout: 60_000 }, async (t) => {
  let asked = false;
  const result = await run({
    ...emptyTrees(t),
    code: ['import sys', '__fwa_host__("looping")', 'try:', '    while True: pass', 'finally:', '    sys.stdout.write("x" * 2000)'].join('\n'),
    hostCall: () => {
      asked = true;
      return '';
    },
    stopRequested: () => asked,
    outputBytes: 1000,
  });
  assert.deepEqual(result.end, { kind: 'LimitExceeded', limit: 'Output' });
});
