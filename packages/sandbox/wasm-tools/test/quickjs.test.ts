import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  QuickJs,
  compileQuickJs,
  describeWasmModule,
  quickJsExports,
  quickJsImports,
  quickJsMaxStackBytes,
  quickJsVersion,
  quickJsWasmSha256,
  wasmModuleFrom,
} from '../src/index.ts';
import type {
  EvalOutcome,
  GuestError,
  HostCallReply,
  LogLevel,
  MainState,
  QuickJsHost,
  QuickJsLimits,
  WasmModule,
} from '../src/index.ts';

// ---------------------------------------------------------------------------
// Support
// ---------------------------------------------------------------------------

const wasmBytes = readFileSync(new URL('../dist/quickjs.wasm', import.meta.url));
const modulePromise: Promise<WasmModule> = compileQuickJs(wasmBytes);

const MIB = 1024 * 1024;
const LIMITS: QuickJsLimits = { memoryBytes: 32 * MIB, stackBytes: 128 * 1024 };

interface AsyncCall {
  readonly callId: number;
  readonly name: string;
  readonly argsJson: string;
}

/** A host that records everything and answers deterministically. */
interface Recorder {
  readonly host: QuickJsHost;
  readonly logs: { level: LogLevel; text: string }[];
  readonly syncCalls: { name: string; argsJson: string }[];
  readonly asyncCalls: AsyncCall[];
  interruptPolls: number;
  /** `shouldInterrupt` answers 'Interrupt' once it has been asked more often than this. */
  interruptAfterPolls: number;
}

/** Small deterministic generator (mulberry32) standing in for the seeded per-run randomness. */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function recorder(overrides: Partial<QuickJsHost> = {}): Recorder {
  const random = seededRandom(42);
  let clock = 1_700_000_000_000;
  const state: Recorder = {
    logs: [],
    syncCalls: [],
    asyncCalls: [],
    interruptPolls: 0,
    interruptAfterPolls: Number.POSITIVE_INFINITY,
    host: {
      shouldInterrupt: () => {
        state.interruptPolls += 1;
        return state.interruptPolls > state.interruptAfterPolls ? 'Interrupt' : 'Continue';
      },
      callSync: (name, argsJson): HostCallReply => {
        state.syncCalls.push({ name, argsJson });
        if (name === 'echo') return { kind: 'Returned', json: argsJson };
        if (name === 'add') {
          const parsed: unknown = JSON.parse(argsJson);
          if (Array.isArray(parsed) && typeof parsed[0] === 'number' && typeof parsed[1] === 'number') {
            return { kind: 'Returned', json: JSON.stringify(parsed[0] + parsed[1]) };
          }
          return { kind: 'Threw', message: 'add needs two numbers' };
        }
        return { kind: 'Threw', message: `no such host function: ${name}` };
      },
      callAsync: (callId, name, argsJson) => {
        state.asyncCalls.push({ callId, name, argsJson });
      },
      log: (level, text) => {
        state.logs.push({ level, text });
      },
      // Each reading is one millisecond later than the one before.
      nowMs: () => clock++,
      random,
      ...overrides,
    },
  };
  return state;
}

async function instance(rec: Recorder = recorder(), limits: QuickJsLimits = LIMITS): Promise<QuickJs> {
  return QuickJs.instantiate(await modulePromise, limits, rec.host);
}

/** The JSON of a successful evaluation, parsed. Fails the test for any other outcome. */
function returned(outcome: EvalOutcome): unknown {
  if (outcome.kind !== 'Returned' || outcome.value.kind !== 'Json') {
    assert.fail(`expected a JSON value, got ${JSON.stringify(outcome)}`);
  }
  const value: unknown = JSON.parse(outcome.value.json);
  return value;
}

function thrown(outcome: EvalOutcome): GuestError {
  if (outcome.kind !== 'Threw') assert.fail(`expected Threw, got ${JSON.stringify(outcome)}`);
  return outcome.error;
}

function fulfilled(state: MainState): unknown {
  if (state.kind !== 'Fulfilled' || state.value.kind !== 'Json') {
    assert.fail(`expected a fulfilled JSON value, got ${JSON.stringify(state)}`);
  }
  const value: unknown = JSON.parse(state.value.json);
  return value;
}

function callNamed(rec: Recorder, name: string): AsyncCall {
  const call = rec.asyncCalls.find((entry) => entry.name === name);
  if (call === undefined) assert.fail(`no async host call named ${name}`);
  return call;
}

// ---------------------------------------------------------------------------
// The artefact
// ---------------------------------------------------------------------------

test('the wasm file is the pinned one', () => {
  const actual = createHash('sha256').update(wasmBytes).digest('hex');
  const pins: unknown = JSON.parse(readFileSync(new URL('../pins.json', import.meta.url), 'utf8'));
  const sidecar = readFileSync(new URL('../dist/quickjs.wasm.sha256', import.meta.url), 'utf8');
  assert.equal(actual, quickJsWasmSha256);
  assert.equal(sidecar, `${actual}  quickjs.wasm\n`);
  assert.ok(typeof pins === 'object' && pins !== null && 'quickjs' in pins);
  const quickjs: unknown = pins.quickjs;
  assert.ok(typeof quickjs === 'object' && quickjs !== null && 'output' in quickjs && 'source' in quickjs);
  assert.deepEqual(quickjs.output, {
    file: 'dist/quickjs.wasm',
    sha256: actual,
    bytes: wasmBytes.length,
    gzipBytes: Reflect.get(Object(quickjs.output), 'gzipBytes'),
  });
  assert.equal(Reflect.get(Object(quickjs.source), 'version'), quickJsVersion);
});

test('the module imports exactly the seven host functions and nothing from WASI', async () => {
  const surface = describeWasmModule(await modulePromise);
  assert.deepEqual(surface.imports, [
    { module: 'host', name: 'call_async', kind: 'function' },
    { module: 'host', name: 'call_sync', kind: 'function' },
    { module: 'host', name: 'log', kind: 'function' },
    { module: 'host', name: 'now_ms', kind: 'function' },
    { module: 'host', name: 'panic', kind: 'function' },
    { module: 'host', name: 'random', kind: 'function' },
    { module: 'host', name: 'should_interrupt', kind: 'function' },
  ]);
  assert.deepEqual(
    surface.imports.map(({ module, name }) => ({ module, name })),
    quickJsImports,
  );
});

test('the module exports its memory and the shim functions only', async () => {
  const surface = describeWasmModule(await modulePromise);
  assert.deepEqual(
    surface.exports.map((entry) => entry.name),
    quickJsExports,
  );
  assert.deepEqual(
    surface.exports.filter((entry) => entry.kind !== 'function'),
    [{ name: 'memory', kind: 'memory' }],
  );
});

test('wasmModuleFrom accepts a compiled module and rejects anything else', async () => {
  const module = await modulePromise;
  assert.equal(wasmModuleFrom(module), module);
  assert.throws(() => wasmModuleFrom(wasmBytes), /expected a WebAssembly.Module/);
});

// ---------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------

test('evaluates expressions to JSON text', async () => {
  const quickJs = await instance();
  assert.deepEqual(quickJs.evalScript('1 + 1', 'a.js'), { kind: 'Returned', value: { kind: 'Json', json: '2' } });
  assert.deepEqual(returned(quickJs.evalScript('({ a: [1, "two", null, true], b: { c: 3.5 } })', 'a.js')), {
    a: [1, 'two', null, true],
    b: { c: 3.5 },
  });
  assert.equal(returned(quickJs.evalScript('[1, 2, 3].map((x) => x * 2).join("-")', 'a.js')), '2-4-6');
  assert.equal(returned(quickJs.evalScript('"grüße 🙂 \\u{1F600}"', 'a.js')), 'grüße 🙂 😀');
  assert.equal(returned(quickJs.evalScript('typeof 10n + (2n ** 64n).toString()', 'a.js')), 'bigint18446744073709551616');
});

test('the code and file name may contain any Unicode text', async () => {
  const quickJs = await instance();
  assert.equal(returned(quickJs.evalScript('const größe = "日本語"; größe + "\\0" + "é"', 'dätei 🙂.js')), '日本語\0é');
  const error = thrown(quickJs.evalScript('null.x', 'dätei 🙂.js'));
  assert.match(error.stack, /dätei 🙂\.js:1:/);
  assert.throws(() => quickJs.evalScript('1', 'a\0b.js'), /NUL/);
});

test('a value without a JSON form is reported as NoJson', async () => {
  const quickJs = await instance();
  for (const code of ['undefined', 'void 0', '(function () {})', 'Symbol("s")', 'var x = 1;']) {
    assert.deepEqual(quickJs.evalScript(code, 'a.js'), { kind: 'Returned', value: { kind: 'NoJson' } }, code);
  }
});

test('globals persist between evaluations of one instance', async () => {
  const quickJs = await instance();
  quickJs.evalScript('var counter = 1; function bump() { return ++counter; }', 'a.js');
  assert.equal(returned(quickJs.evalScript('bump() + bump()', 'b.js')), 5);
});

test('guest exceptions come back with name, message and stack', async () => {
  const quickJs = await instance();

  const typeError = thrown(quickJs.evalScript('function inner() {\n  null.x;\n}\ninner();', 'boom.js'));
  assert.equal(typeError.name, 'TypeError');
  assert.equal(typeError.message, "cannot read property 'x' of null");
  assert.equal(typeError.stack, '    at inner (boom.js:2:7)\n    at <eval> (boom.js:4:6)\n');

  const custom = thrown(
    quickJs.evalScript('class Denied extends Error { name = "Denied" }\nthrow new Denied("no rule allows this")', 'custom.js'),
  );
  assert.equal(custom.name, 'Denied');
  assert.equal(custom.message, 'no rule allows this');
  assert.match(custom.stack, /custom\.js:2:/);

  const reference = thrown(quickJs.evalScript('missing + 1', 'ref.js'));
  assert.equal(reference.name, 'ReferenceError');
  assert.match(reference.message, /missing/);

  const syntax = thrown(quickJs.evalScript('let let = ;', 'syntax.js'));
  assert.equal(syntax.name, 'SyntaxError');
  assert.match(syntax.stack, /syntax\.js:1:/);

  const range = thrown(quickJs.evalScript('new Array(-1)', 'range.js'));
  assert.equal(range.name, 'RangeError');
});

test('a thrown value that is not an Error is described as ThrownValue', async () => {
  const quickJs = await instance();
  assert.deepEqual(thrown(quickJs.evalScript('throw 42', 'a.js')), { name: 'ThrownValue', message: '42', stack: '' });
  assert.deepEqual(thrown(quickJs.evalScript('throw "plain text"', 'a.js')), {
    name: 'ThrownValue',
    message: 'plain text',
    stack: '',
  });
  assert.deepEqual(thrown(quickJs.evalScript('throw { toString() { throw new Error("no") } }', 'a.js')), {
    name: 'ThrownValue',
    message: '[value that cannot be converted to a string]',
    stack: '',
  });
});

test('an error with hostile fields is still reported', async () => {
  const quickJs = await instance();
  const error = thrown(
    quickJs.evalScript(
      'const e = new Error("m"); Object.defineProperty(e, "name", { get() { throw new Error("getter") } }); e.message = 7; throw e',
      'a.js',
    ),
  );
  assert.equal(error.name, '');
  assert.equal(error.message, '7');
});

test('a completion value that JSON.stringify rejects is a guest TypeError', async () => {
  const quickJs = await instance();
  const cycle = thrown(quickJs.evalScript('const a = {}; a.self = a; a', 'a.js'));
  assert.equal(cycle.name, 'TypeError');
  assert.match(cycle.message, /circular/);
  assert.equal(thrown(quickJs.evalScript('10n', 'a.js')).name, 'TypeError');
});

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

test('an infinite loop is stopped by the interrupt handler and the instance is finished', async () => {
  const rec = recorder();
  rec.interruptAfterPolls = 5;
  const quickJs = await instance(rec);
  assert.deepEqual(quickJs.evalScript('for (;;) {}', 'loop.js'), { kind: 'Interrupted' });
  assert.equal(rec.interruptPolls, 6);
  assert.throws(() => quickJs.evalScript('1', 'after.js'), /finished QuickJs instance \(the host interrupted it\)/);
  assert.throws(() => quickJs.runJobs(), /finished QuickJs instance/);
  assert.throws(() => quickJs.memoryUsedBytes(), /finished QuickJs instance/);
  quickJs.dispose();
});

test('the interrupt cannot be caught or outlived by guest code', async () => {
  const scripts = [
    'for (;;) { try { for (;;) {} } catch (e) {} finally { for (;;) {} } }',
    // An async function turns the abort into a rejection and returns to its caller.
    'for (;;) { try { (async () => { for (let i = 0; i < 1e6; i++); })() } catch {} }',
    'const f = async () => { for (let i = 0; i < 1e6; i++); }; for (;;) { f() }',
    'const f = () => { for (let i = 0; i < 1e6; i++); }; for (;;) { try { new Promise(f) } catch {} }',
    'async function f() { try { for (;;); } finally { for (;;); } } f(); 1',
    '[1, 2, 3].forEach(function spin() { for (;;) {} })',
  ];
  for (const script of scripts) {
    const rec = recorder();
    rec.interruptAfterPolls = 3;
    const quickJs = await instance(rec);
    const started = performance.now();
    assert.deepEqual(quickJs.evalScript(script, 'evade.js'), { kind: 'Interrupted' }, script);
    assert.ok(performance.now() - started < 5_000, `took too long: ${script}`);
  }
});

test('a deadline on the host clock stops a busy script', async () => {
  let deadline = Number.POSITIVE_INFINITY;
  const rec = recorder({ shouldInterrupt: () => (performance.now() > deadline ? 'Interrupt' : 'Continue') });
  const quickJs = await instance(rec);
  const started = performance.now();
  deadline = started + 50;
  assert.deepEqual(quickJs.evalScript('let n = 0; while (true) { n = (n + 1) % 1000 }', 'busy.js'), { kind: 'Interrupted' });
  const elapsed = performance.now() - started;
  assert.ok(elapsed >= 50 && elapsed < 2_000, `stopped after ${elapsed} ms`);
});

test('an allocation bomb ends in OutOfMemory and the wasm memory stays within the limit', async () => {
  const limits: QuickJsLimits = { memoryBytes: 16 * MIB, stackBytes: 128 * 1024 };
  const bombs = [
    'const a = []; for (;;) a.push({ index: a.length, text: "x".repeat(100) })',
    'const a = []; for (;;) a.push(new Uint8Array(1 << 20))',
    'new ArrayBuffer(1 << 30)',
    'let s = "x".repeat(1 << 20); const parts = []; for (;;) parts.push(s + parts.length)',
    'const m = new Map(); for (let i = 0; ; i++) m.set(i, [i])',
  ];
  for (const bomb of bombs) {
    const quickJs = await instance(recorder(), limits);
    const before = quickJs.wasmMemoryBytes();
    assert.deepEqual(quickJs.evalScript(bomb, 'bomb.js'), { kind: 'OutOfMemory' }, bomb);
    assert.ok(quickJs.memoryUsedBytes() <= limits.memoryBytes, bomb);
    assert.ok(quickJs.wasmMemoryBytes() <= before + limits.memoryBytes, bomb);
  }
});

test('the instance survives OutOfMemory, and guest code can catch it', async () => {
  const quickJs = await instance(recorder(), { memoryBytes: 16 * MIB, stackBytes: 128 * 1024 });
  assert.deepEqual(quickJs.evalScript('(function () { const a = []; for (;;) a.push([a.length]) })()', 'bomb.js'), {
    kind: 'OutOfMemory',
  });
  assert.equal(returned(quickJs.evalScript('6 * 7', 'after.js')), 42);
  assert.equal(
    returned(
      quickJs.evalScript(
        'function bomb() { const a = []; for (;;) a.push([a.length]) }\ntry { bomb() } catch (e) { `${e.name}: ${e.message}` }',
        'catch.js',
      ),
    ),
    'InternalError: out of memory',
  );
  assert.ok(quickJs.memoryUsedBytes() < 2 * MIB, 'the bomb was released');
});

test('memoryUsedBytes follows the guest heap', async () => {
  const quickJs = await instance();
  const empty = quickJs.memoryUsedBytes();
  assert.ok(empty > 50_000 && empty < 1 * MIB, `a fresh context uses ${empty} bytes`);
  quickJs.evalScript('globalThis.big = new Uint8Array(4 << 20)', 'a.js');
  assert.ok(quickJs.memoryUsedBytes() >= empty + 4 * MIB);
  quickJs.evalScript('delete globalThis.big', 'a.js');
  assert.ok(quickJs.memoryUsedBytes() < empty + MIB);
});

test('deep recursion ends in StackOverflow, detected by the engine at this limit', async () => {
  const quickJs = await instance();
  assert.deepEqual(quickJs.evalScript('function down(n) { return down(n + 1) + 1 }\ndown(0)', 'deep.js'), {
    kind: 'StackOverflow',
    detectedBy: 'Engine',
  });
  // The instance is still usable, and guest code sees the engine's InternalError.
  assert.deepEqual(
    returned(
      quickJs.evalScript(
        'let depth = 0; function down() { depth++; down() }\ntry { down() } catch (e) { [e.name, e.message, depth > 100] }',
        'deep.js',
      ),
    ),
    ['InternalError', 'stack overflow', true],
  );
});

test('recursion inside the engine itself also ends in StackOverflow', async () => {
  // The engine measures its limit on the wasm shadow stack. Its recursive
  // parsers use little of that and much of the host's call stack, so for them
  // the host's stack can run out first even at a small limit. Either way the
  // outcome is typed; only the host-detected one finishes the instance.
  for (const code of ['JSON.parse("[".repeat(200000))', 'eval("(".repeat(200000))', 'new Function("[".repeat(200000))']) {
    const quickJs = await instance(recorder(), { memoryBytes: 64 * MIB, stackBytes: 64 * 1024 });
    const outcome = quickJs.evalScript(code, 'nested.js');
    assert.equal(outcome.kind, 'StackOverflow', code);
    if (outcome.kind === 'StackOverflow' && outcome.detectedBy === 'Engine') {
      assert.equal(returned(quickJs.evalScript('1', 'after.js')), 1);
    } else {
      assert.throws(() => quickJs.evalScript('1', 'after.js'), /the host call stack overflowed/);
    }
  }
});

test('with the largest stack limit, recursion still ends in StackOverflow', async () => {
  // Which stack runs out first depends on the host's own stack size. On Node's
  // default it is the host stack, and that finishes the instance.
  const quickJs = await instance(recorder(), { memoryBytes: 64 * MIB, stackBytes: quickJsMaxStackBytes });
  const outcome = quickJs.evalScript('function down() { down() }\ndown()', 'deep.js');
  assert.equal(outcome.kind, 'StackOverflow');
  if (outcome.kind === 'StackOverflow' && outcome.detectedBy === 'Host') {
    assert.throws(() => quickJs.evalScript('1', 'after.js'), /finished QuickJs instance \(the host call stack overflowed\)/);
  } else {
    assert.equal(returned(quickJs.evalScript('1', 'after.js')), 1);
  }
});

test('limits are required to be in range', async () => {
  const module = await modulePromise;
  const host = recorder().host;
  assert.throws(() => QuickJs.instantiate(module, { memoryBytes: 0, stackBytes: 1024 }, host), RangeError);
  assert.throws(() => QuickJs.instantiate(module, { memoryBytes: 1.5, stackBytes: 1024 }, host), RangeError);
  assert.throws(() => QuickJs.instantiate(module, { memoryBytes: MIB, stackBytes: 0 }, host), RangeError);
  assert.throws(
    () => QuickJs.instantiate(module, { memoryBytes: MIB, stackBytes: quickJsMaxStackBytes + 1 }, host),
    /stackBytes must be an integer between 1 and 983040/,
  );
  assert.throws(
    () => QuickJs.instantiate(module, { memoryBytes: 64 * 1024, stackBytes: 64 * 1024 }, host),
    /memoryBytes 65536 is too small to create a QuickJS context/,
  );
  QuickJs.instantiate(module, { memoryBytes: MIB, stackBytes: quickJsMaxStackBytes }, host).dispose();
});

// ---------------------------------------------------------------------------
// Host calls
// ---------------------------------------------------------------------------

test('synchronous host calls pass JSON text both ways', async () => {
  const rec = recorder();
  const quickJs = await instance(rec);
  assert.equal(returned(quickJs.evalScript('JSON.parse(__hostCallSync("add", JSON.stringify([2, 40])))', 'a.js')), 42);
  assert.deepEqual(
    returned(quickJs.evalScript('JSON.parse(__hostCallSync("echo", JSON.stringify({ text: "héllo 🙂", n: [1, 2] })))', 'a.js')),
    { text: 'héllo 🙂', n: [1, 2] },
  );
  assert.equal(returned(quickJs.evalScript('typeof __hostCallSync("echo", "[]")', 'a.js')), 'string');
  assert.deepEqual(rec.syncCalls, [
    { name: 'add', argsJson: '[2,40]' },
    { name: 'echo', argsJson: '{"text":"héllo 🙂","n":[1,2]}' },
    { name: 'echo', argsJson: '[]' },
  ]);
});

test('a large payload survives the round trip while the memory grows', async () => {
  const quickJs = await instance();
  assert.equal(
    returned(
      quickJs.evalScript(
        'const big = JSON.stringify("ab€".repeat(700000)); const back = __hostCallSync("echo", big); back === big && back.length',
        'a.js',
      ),
    ),
    2_100_002,
  );
});

test('a failed synchronous host call is an Error the guest can catch', async () => {
  const quickJs = await instance();
  assert.deepEqual(
    returned(
      quickJs.evalScript(
        'try { __hostCallSync("missing", "null") } catch (e) { [e instanceof Error, e.name, e.message, typeof e.stack] }',
        'a.js',
      ),
    ),
    [true, 'Error', 'no such host function: missing', 'string'],
  );
  const uncaught = thrown(quickJs.evalScript('__hostCallSync("add", "[1]")', 'uncaught.js'));
  assert.deepEqual([uncaught.name, uncaught.message], ['Error', 'add needs two numbers']);
  assert.match(uncaught.stack, /uncaught\.js:1:/);
});

test('the host-call primitives take two strings', async () => {
  const quickJs = await instance();
  for (const call of ['__hostCallSync("echo")', '__hostCallSync("echo", {})', '__hostCallAsync(1, "2")', '__hostCallAsync()']) {
    const error = thrown(quickJs.evalScript(call, 'a.js'));
    assert.equal(error.name, 'TypeError', call);
    assert.match(error.message, /both arguments must be strings/, call);
  }
});

test('lone surrogates in names and arguments reach the host as U+FFFD', async () => {
  const rec = recorder();
  const quickJs = await instance(rec);
  quickJs.evalScript('__hostCallSync("echo", "a\\ud800b")', 'a.js');
  assert.deepEqual(rec.syncCalls, [{ name: 'echo', argsJson: 'a�b' }]);
});

test('async host calls: several pending, settled out of order, awaited with Promise.all', async () => {
  const rec = recorder();
  const quickJs = await instance(rec);
  const code = `
    const order = [];
    const call = (name, value) =>
      __hostCallAsync(name, JSON.stringify(value)).then((json) => { order.push(name); return JSON.parse(json); });
    const [a, b, c] = await Promise.all([call("first", 1), call("second", 2), call("third", 3)]);
    const d = await call("fourth", a + b + c);
    return { a, b, c, d, order };
  `;
  assert.deepEqual(quickJs.startAsyncMain(code, 'main.js'), { kind: 'Started' });
  // The three calls were requested before the first await gave up control.
  assert.deepEqual(
    rec.asyncCalls.map((call) => [call.name, call.argsJson]),
    [
      ['first', '1'],
      ['second', '2'],
      ['third', '3'],
    ],
  );
  assert.deepEqual(new Set(rec.asyncCalls.map((call) => call.callId)).size, 3);
  assert.deepEqual(quickJs.runJobs(), { kind: 'Idle' });
  assert.deepEqual(quickJs.mainState(), { kind: 'Pending' });

  // Answer in a different order than requested.
  assert.deepEqual(quickJs.settle(callNamed(rec, 'third').callId, { kind: 'Resolve', text: '30' }), { kind: 'Settled' });
  assert.deepEqual(quickJs.runJobs(), { kind: 'Idle' });
  assert.deepEqual(quickJs.mainState(), { kind: 'Pending' });
  quickJs.settle(callNamed(rec, 'first').callId, { kind: 'Resolve', text: '10' });
  quickJs.settle(callNamed(rec, 'second').callId, { kind: 'Resolve', text: '20' });
  // Nothing runs until the jobs are run.
  assert.equal(rec.asyncCalls.length, 3);
  assert.deepEqual(quickJs.runJobs(), { kind: 'Idle' });
  assert.deepEqual(quickJs.mainState(), { kind: 'Pending' });

  const fourth = callNamed(rec, 'fourth');
  assert.equal(fourth.argsJson, '60');
  quickJs.settle(fourth.callId, { kind: 'Resolve', text: '"done"' });
  assert.deepEqual(quickJs.runJobs(), { kind: 'Idle' });
  assert.deepEqual(fulfilled(quickJs.mainState()), {
    a: 10,
    b: 20,
    c: 30,
    d: 'done',
    order: ['third', 'first', 'second', 'fourth'],
  });
  // Observing the state again gives the same answer.
  assert.equal(quickJs.mainState().kind, 'Fulfilled');
});

test('a rejected async host call is an Error the guest can catch', async () => {
  const rec = recorder();
  const quickJs = await instance(rec);
  const code = `
    let caught;
    try { await __hostCallAsync("fetch", '"https://example.invalid"') }
    catch (e) { caught = [e instanceof Error, e.name, e.message] }
    const other = await __hostCallAsync("fetch", '"second"');
    return { caught, other };
  `;
  assert.deepEqual(quickJs.startAsyncMain(code, 'main.js'), { kind: 'Started' });
  quickJs.settle(callNamed(rec, 'fetch').callId, { kind: 'Reject', message: 'Denied: no egress rule allows example.invalid' });
  assert.deepEqual(quickJs.runJobs(), { kind: 'Idle' });
  const second = rec.asyncCalls[1];
  assert.ok(second !== undefined);
  quickJs.settle(second.callId, { kind: 'Resolve', text: '"ok"' });
  quickJs.runJobs();
  assert.deepEqual(fulfilled(quickJs.mainState()), {
    caught: [true, 'Error', 'Denied: no egress rule allows example.invalid'],
    other: '"ok"',
  });
});

test('an uncaught rejection of a host call rejects the main promise', async () => {
  const rec = recorder();
  const quickJs = await instance(rec);
  quickJs.startAsyncMain('const value = await __hostCallAsync("x", "1");\nreturn value;', 'main.js');
  quickJs.settle(callNamed(rec, 'x').callId, { kind: 'Reject', message: 'tool failed' });
  quickJs.runJobs();
  const state = quickJs.mainState();
  assert.equal(state.kind, 'Rejected');
  if (state.kind === 'Rejected') assert.deepEqual([state.error.name, state.error.message], ['Error', 'tool failed']);
});

test('settling an unknown or already settled call is a bug and throws', async () => {
  const rec = recorder();
  const quickJs = await instance(rec);
  quickJs.startAsyncMain('await __hostCallAsync("x", "1")', 'main.js');
  const { callId } = callNamed(rec, 'x');
  assert.throws(() => quickJs.settle(callId + 1, { kind: 'Resolve', text: '1' }), /no pending async host call has id/);
  assert.throws(() => quickJs.settle(1.5, { kind: 'Resolve', text: '1' }), /callId must be an integer/);
  quickJs.settle(callId, { kind: 'Resolve', text: '1' });
  assert.throws(() => quickJs.settle(callId, { kind: 'Resolve', text: '1' }), /no pending async host call has id/);
  // The instance is still fine.
  quickJs.runJobs();
  assert.deepEqual(quickJs.mainState(), { kind: 'Fulfilled', value: { kind: 'NoJson' } });
});

test('async main: return value, no value, thrown error with the right line, syntax error', async () => {
  const withValue = await instance();
  assert.deepEqual(withValue.startAsyncMain('const x = await Promise.resolve(20);\nreturn x + 1;', 'main.js'), { kind: 'Started' });
  assert.deepEqual(withValue.mainState(), { kind: 'Pending' });
  withValue.runJobs();
  assert.equal(fulfilled(withValue.mainState()), 21);

  const synchronous = await instance();
  synchronous.startAsyncMain('return [1, 2, 3].length', 'main.js');
  assert.equal(fulfilled(synchronous.mainState()), 3);

  const noValue = await instance();
  noValue.startAsyncMain('await null;', 'main.js');
  noValue.runJobs();
  assert.deepEqual(noValue.mainState(), { kind: 'Fulfilled', value: { kind: 'NoJson' } });

  const throwing = await instance();
  assert.deepEqual(throwing.startAsyncMain('await null;\nfunction f() {\n  throw new RangeError("bad");\n}\nf();', 'main.js'), {
    kind: 'Started',
  });
  throwing.runJobs();
  const rejected = throwing.mainState();
  assert.equal(rejected.kind, 'Rejected');
  if (rejected.kind === 'Rejected') {
    assert.deepEqual([rejected.error.name, rejected.error.message], ['RangeError', 'bad']);
    assert.match(rejected.error.stack, /at f \(main\.js:3:/);
    assert.match(rejected.error.stack, /main\.js:5:/);
  }

  const syntax = await instance();
  const outcome = syntax.startAsyncMain('const = 1;', 'main.js');
  assert.equal(outcome.kind, 'Threw');
  if (outcome.kind === 'Threw') assert.equal(outcome.error.name, 'SyntaxError');
  assert.throws(() => syntax.mainState(), /mainState called before startAsyncMain succeeded/);
  // After a syntax error the main can still be started.
  assert.deepEqual(syntax.startAsyncMain('return 1', 'main.js'), { kind: 'Started' });
  assert.throws(() => syntax.startAsyncMain('return 2', 'main.js'), /already called/);
});

test('code that closes the async wrapper itself is refused', async () => {
  const quickJs = await instance();
  const outcome = quickJs.startAsyncMain('}); (function () { return 1;', 'main.js');
  assert.deepEqual(outcome, {
    kind: 'Threw',
    error: { name: 'SyntaxError', message: 'the code is not the body of a single async function', stack: '' },
  });
});

test('runJobs is stopped by the interrupt handler', async () => {
  const rec = recorder();
  const quickJs = await instance(rec);
  assert.equal(returned(quickJs.evalScript('function again() { return Promise.resolve().then(again) }\nagain(); 1', 'jobs.js')), 1);
  rec.interruptAfterPolls = rec.interruptPolls + 100;
  assert.deepEqual(quickJs.runJobs(), { kind: 'Interrupted' });
  assert.throws(() => quickJs.runJobs(), /finished QuickJs instance/);
});

test('an interrupt inside the async main is reported by the call that was running', async () => {
  const rec = recorder();
  const quickJs = await instance(rec);
  assert.deepEqual(quickJs.startAsyncMain('await null; for (;;) {}', 'main.js'), { kind: 'Started' });
  rec.interruptAfterPolls = rec.interruptPolls + 3;
  assert.deepEqual(quickJs.runJobs(), { kind: 'Interrupted' });

  const immediate = recorder();
  immediate.interruptAfterPolls = 2;
  const second = await instance(immediate);
  assert.deepEqual(second.startAsyncMain('for (;;) {}', 'main.js'), { kind: 'Interrupted' });
});

test('running out of memory inside the async main is OutOfMemory', async () => {
  const quickJs = await instance(recorder(), { memoryBytes: 16 * MIB, stackBytes: 128 * 1024 });
  quickJs.startAsyncMain('await null; const a = []; for (;;) a.push([1, 2, 3, a.length])', 'main.js');
  assert.deepEqual(quickJs.runJobs(), { kind: 'Idle' });
  assert.deepEqual(quickJs.mainState(), { kind: 'OutOfMemory' });
});

// ---------------------------------------------------------------------------
// Determinism, console, isolation
// ---------------------------------------------------------------------------

test('Date and Math.random come from the host and repeat exactly', async () => {
  const script = `
    const first = Date.now();
    const made = new Date();
    JSON.stringify({
      first,
      made: made.getTime(),
      iso: made.toISOString(),
      text: Date().slice(0, 15),
      offset: made.getTimezoneOffset(),
      random: [Math.random(), Math.random(), Math.random()],
      later: Date.now(),
    })
  `;
  const run = async (): Promise<unknown> => returned((await instance(recorder())).evalScript(script, 'time.js'));
  const one = await run();
  const two = await run();
  assert.equal(one, two);
  const expectedRandom = seededRandom(42);
  // The engine reads the clock once while it creates the context (to seed the
  // random state it never uses, because Math.random is routed to the host).
  assert.deepEqual(JSON.parse(String(one)), {
    first: 1_700_000_000_001,
    made: 1_700_000_000_002,
    iso: '2023-11-14T22:13:20.002Z',
    text: 'Tue Nov 14 2023',
    offset: 0,
    random: [expectedRandom(), expectedRandom(), expectedRandom()],
    later: 1_700_000_000_004,
  });
});

test('a different host seed gives different values', async () => {
  const rec = recorder({ random: seededRandom(7), nowMs: () => 86_400_000.75 });
  const quickJs = await instance(rec);
  const expected = seededRandom(7);
  assert.deepEqual(returned(quickJs.evalScript('[Math.random(), Date.now(), new Date().toISOString()]', 'a.js')), [
    expected(),
    86_400_000,
    '1970-01-02T00:00:00.000Z',
  ]);
});

test('console output is captured by level', async () => {
  const rec = recorder();
  const quickJs = await instance(rec);
  quickJs.evalScript(
    `console.log("plain", 1, true, null, undefined);
     console.info({ a: 1, b: [1, 2, { c: "deep" }] });
     console.warn("multi\\nline", "ünï 🙂");
     console.error(new TypeError("bad thing"));
     console.log();`,
    'console.js',
  );
  assert.deepEqual(rec.logs.slice(0, 3), [
    { level: 'log', text: 'plain 1 true null undefined' },
    // The engine's value printer stops at depth 2, 100 items and 1000 characters per string.
    { level: 'info', text: '{ a: 1, b: [ 1, 2, [Object] ] }' },
    { level: 'warn', text: 'multi\nline ünï 🙂' },
  ]);
  assert.equal(rec.logs[3]?.level, 'error');
  assert.match(rec.logs[3]?.text ?? '', /TypeError: bad thing/);
  assert.deepEqual(rec.logs[4], { level: 'log', text: '' });
  assert.equal(returned(quickJs.evalScript('Object.keys(console).length + ":" + typeof console.debug', 'a.js')), '0:undefined');
});

test('the guest sees the language, console and the two host-call primitives, nothing else', async () => {
  const quickJs = await instance();
  const names = returned(quickJs.evalScript('Object.getOwnPropertyNames(globalThis).sort()', 'globals.js'));
  assert.deepEqual(names, [
    'AggregateError',
    'Array',
    'ArrayBuffer',
    'BigInt',
    'BigInt64Array',
    'BigUint64Array',
    'Boolean',
    'DataView',
    'Date',
    'Error',
    'EvalError',
    'FinalizationRegistry',
    'Float16Array',
    'Float32Array',
    'Float64Array',
    'Function',
    'Infinity',
    'Int16Array',
    'Int32Array',
    'Int8Array',
    'InternalError',
    'Iterator',
    'JSON',
    'Map',
    'Math',
    'NaN',
    'Number',
    'Object',
    'Promise',
    'Proxy',
    'RangeError',
    'ReferenceError',
    'Reflect',
    'RegExp',
    'Set',
    'SharedArrayBuffer',
    'String',
    'Symbol',
    'SyntaxError',
    'TypeError',
    'URIError',
    'Uint16Array',
    'Uint32Array',
    'Uint8Array',
    'Uint8ClampedArray',
    'WeakMap',
    'WeakRef',
    'WeakSet',
    '__hostCallAsync',
    '__hostCallSync',
    'console',
    'decodeURI',
    'decodeURIComponent',
    'encodeURI',
    'encodeURIComponent',
    'escape',
    'eval',
    'globalThis',
    'isFinite',
    'isNaN',
    'parseFloat',
    'parseInt',
    'undefined',
    'unescape',
  ]);
  assert.deepEqual(
    returned(
      quickJs.evalScript(
        '["setTimeout", "setInterval", "queueMicrotask", "fetch", "os", "std", "require", "process", "performance", "Atomics", "print", "scriptArgs"].filter((name) => name in globalThis)',
        'globals.js',
      ),
    ),
    [],
  );
});

test('the primitives can be removed, leaving a context with no capabilities', async () => {
  const rec = recorder();
  const quickJs = await instance(rec);
  quickJs.evalScript('delete globalThis.__hostCallSync; delete globalThis.__hostCallAsync;', 'prelude.js');
  assert.equal(thrown(quickJs.evalScript('__hostCallSync("echo", "1")', 'hook.js')).name, 'ReferenceError');
  assert.deepEqual(rec.syncCalls, []);
});

test('two instances share nothing', async () => {
  const first = await instance();
  const second = await instance();
  first.evalScript('globalThis.secret = "first"; Object.prototype.polluted = true; Array.prototype.push = null;', 'a.js');
  assert.deepEqual(
    returned(second.evalScript('[typeof secret, ({}).polluted === undefined, typeof [].push]', 'b.js')),
    ['undefined', true, 'function'],
  );
  second.evalScript('globalThis.secret = "second"', 'b.js');
  assert.equal(returned(first.evalScript('secret', 'a.js')), 'first');

  // A third instance created after both were used starts clean too.
  first.dispose();
  const third = await instance();
  assert.equal(returned(third.evalScript('typeof secret + typeof ({}).polluted', 'c.js')), 'undefinedundefined');
});

test('a disposed instance refuses every call; dispose is repeatable', async () => {
  const quickJs = await instance();
  quickJs.dispose();
  quickJs.dispose();
  assert.throws(() => quickJs.evalScript('1', 'a.js'), /disposed QuickJs instance/);
  assert.throws(() => quickJs.runJobs(), /disposed QuickJs instance/);
  assert.throws(() => quickJs.wasmMemoryBytes(), /disposed QuickJs instance/);
});

test('100 instances created and disposed in a loop do not accumulate host memory, even with every disposed object kept', () => {
  // In a process of its own, with the collector run after every ten instances:
  // resident memory then shows what the binding holds, not when the collector
  // happened to run (it lags under load, so a bound on an uncollected process
  // was a bound on the machine's load).
  const probe = fileURLToPath(new URL('./quickjs-memory-probe.ts', import.meta.url));
  const ran = spawnSync(process.execPath, ['--expose-gc', probe], { encoding: 'utf8', timeout: 120_000 });
  assert.equal(ran.status, 0, ran.stderr);
  const measured: unknown = JSON.parse(ran.stdout);
  const field = (name: string): number => {
    const value: unknown = typeof measured === 'object' && measured !== null ? Reflect.get(measured, name) : undefined;
    if (typeof value !== 'number') assert.fail(`the probe printed no ${name}: ${ran.stdout}`);
    return value;
  };
  assert.equal(field('instances'), 100);
  // Measured: about 90 MiB, ten instances of 9.3 MiB between collections. With
  // the engines held, 840 MiB.
  const grown = field('peak') - field('before');
  assert.ok(grown < 300 * MIB, `resident memory grew by ${Math.round(grown / MIB)} MiB`);
});

// ---------------------------------------------------------------------------
// Host callbacks that misbehave are bugs: loud, and the instance is finished
// ---------------------------------------------------------------------------

test('a host callback that throws ends the instance and surfaces its error', async () => {
  const failure = new Error('host bug');
  const rec = recorder({
    callSync: () => {
      throw failure;
    },
  });
  const quickJs = await instance(rec);
  assert.throws(
    () => quickJs.evalScript('try { __hostCallSync("x", "1") } catch (e) { "swallowed" }', 'a.js'),
    (error) => error === failure,
  );
  assert.throws(() => quickJs.evalScript('1', 'a.js'), /finished QuickJs instance/);
});

test('a host callback that calls back into the same instance is refused', async () => {
  const holder: { quickJs: QuickJs | undefined } = { quickJs: undefined };
  const rec = recorder({
    callSync: () => {
      holder.quickJs?.evalScript('1', 'reentrant.js');
      return { kind: 'Returned', json: 'null' };
    },
  });
  holder.quickJs = await instance(rec);
  assert.throws(() => holder.quickJs?.evalScript('__hostCallSync("x", "1")', 'a.js'), /called from inside a host callback/);
});

test('a host that returns a value outside its contract is refused', async () => {
  const badRandom = await instance(recorder({ random: () => 1 }));
  assert.throws(() => badRandom.evalScript('Math.random()', 'a.js'), /QuickJsHost.random returned 1/);
  const module = await modulePromise;
  assert.throws(
    () => QuickJs.instantiate(module, LIMITS, recorder({ nowMs: () => Number.NaN }).host),
    /QuickJsHost.nowMs returned NaN/,
  );
});
