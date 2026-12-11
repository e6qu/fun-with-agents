// The test runner (18.3 step 5, V11): a fixed program that runs in the
// sandbox's JavaScript engine after the TypeScript compiler has been loaded
// there. It runs test files written for `node:test` and `node:assert`, with
// the modules they import, inside the engine: each module is read from the
// workspace through one synchronous host call, turned into a CommonJS module by
// the compiler's `transpileModule`, and evaluated there.
//
// What it can run is what such a test imports: relative paths, `@fwa/<name>`
// (the main entry of a package of the checkout at `root`, its
// `packages/<component>/<name>/src/index.ts`), `node:test`, and `node:assert` or
// `node:assert/strict`. A file that imports anything else, or uses what the
// engine does not have (timers, the file system, the network, processes), is
// reported as failed with what it reached for. The pure packages and their
// tests are of the first kind; the shell is of the second.
//
// The guest answers with a JSON report: for each file, its tests in order and
// how each ended, or why the file could not be loaded.

/** Bumped when what the runner reports changes. */
const TEST_RUNNER_REVISION = 3;

/**
 * Evaluates to nothing and leaves `__fwaRunTests(root, files)` behind: an
 * async function whose promise is fulfilled with the report.
 */
export const TEST_RUNNER_PROGRAM: string = String.raw`
var __fwaRunTests = (function () {
  'use strict';

  function hostRead(path) {
    return JSON.parse(__hostCallSync('read', JSON.stringify([path])));
  }

  function dirname(path) {
    var cut = path.lastIndexOf('/');
    return cut <= 0 ? '/' : path.slice(0, cut);
  }

  function normalise(path) {
    var out = [];
    var parts = path.split('/');
    for (var i = 0; i < parts.length; i++) {
      var part = parts[i];
      if (part === '' || part === '.') continue;
      if (part === '..') { if (out.length === 0) throw new Error('the path ' + path + ' leaves the root'); out.pop(); continue; }
      out.push(part);
    }
    return '/' + out.join('/');
  }

  // --- what Node and the browsers have and the engine does not -----------------------------
  // UTF-8 only, which is all the pure packages use. A fatal decoder throws on bytes that are not UTF-8.

  function TextEncoderShim() {}
  TextEncoderShim.prototype.encode = function (text) {
    text = text === undefined ? '' : String(text);
    var out = [];
    for (var i = 0; i < text.length; i++) {
      var code = text.codePointAt(i);
      if (code > 0xffff) i++;
      if (code >= 0xd800 && code <= 0xdfff) code = 0xfffd;
      if (code < 0x80) out.push(code);
      else if (code < 0x800) out.push(0xc0 | (code >> 6), 0x80 | (code & 63));
      else if (code < 0x10000) out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
      else out.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 63), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
    }
    return new Uint8Array(out);
  };
  TextEncoderShim.prototype.encoding = 'utf-8';

  function TextDecoderShim(label, options) {
    if (label !== undefined && String(label).toLowerCase().replace('-', '') !== 'utf8') throw new RangeError('only utf-8 is decoded in the sandbox');
    this.fatal = options !== undefined && options !== null && options.fatal === true;
    this.ignoreBOM = options !== undefined && options !== null && options.ignoreBOM === true;
    this.encoding = 'utf-8';
  }
  TextDecoderShim.prototype.decode = function (input) {
    var bytes = input === undefined ? new Uint8Array(0) : input instanceof Uint8Array ? input : ArrayBuffer.isView(input) ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength) : new Uint8Array(input);
    var fatal = this.fatal;
    var out = '';
    var bad = function () { if (fatal) throw new TypeError('The encoded data was not valid for encoding utf-8'); out += '�'; };
    var i = 0;
    if (!this.ignoreBOM && bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) i = 3;
    while (i < bytes.length) {
      var b = bytes[i];
      var need = b < 0x80 ? 0 : b >= 0xc2 && b <= 0xdf ? 1 : b >= 0xe0 && b <= 0xef ? 2 : b >= 0xf0 && b <= 0xf4 ? 3 : -1;
      if (need < 0) { bad(); i++; continue; }
      if (need === 0) { out += String.fromCharCode(b); i++; continue; }
      var code = b & (need === 1 ? 0x1f : need === 2 ? 0x0f : 0x07);
      var lower = need === 2 && b === 0xe0 ? 0xa0 : need === 3 && b === 0xf0 ? 0x90 : 0x80;
      var upper = need === 2 && b === 0xed ? 0x9f : need === 3 && b === 0xf4 ? 0x8f : 0xbf;
      var j = 1;
      for (; j <= need; j++) {
        var next = bytes[i + j];
        if (next === undefined || next < (j === 1 ? lower : 0x80) || next > (j === 1 ? upper : 0xbf)) break;
        code = (code << 6) | (next & 63);
      }
      if (j <= need) { bad(); i += j; continue; }
      out += String.fromCodePoint(code);
      i += need + 1;
    }
    return out;
  };

  if (typeof globalThis.TextEncoder === 'undefined') globalThis.TextEncoder = TextEncoderShim;
  if (typeof globalThis.TextDecoder === 'undefined') globalThis.TextDecoder = TextDecoderShim;

  // --- node:assert ------------------------------------------------------------------

  function AssertionError(message) {
    var error = new Error(message);
    error.name = 'AssertionError';
    return error;
  }

  function show(value) {
    try {
      if (typeof value === 'string') return JSON.stringify(value);
      if (typeof value === 'bigint') return String(value) + 'n';
      if (value instanceof Uint8Array) return 'Uint8Array [' + Array.prototype.slice.call(value, 0, 32).join(', ') + (value.length > 32 ? ', ...' : '') + ']';
      if (value instanceof Map) return 'Map ' + JSON.stringify(Array.from(value.entries()));
      if (value instanceof Set) return 'Set ' + JSON.stringify(Array.from(value.values()));
      var text = JSON.stringify(value, function (key, inner) { return typeof inner === 'bigint' ? String(inner) + 'n' : inner === undefined ? '<undefined>' : inner; });
      return text === undefined ? String(value) : text.length > 2000 ? text.slice(0, 2000) + '...' : text;
    } catch (cause) {
      return String(value);
    }
  }

  function deepEqual(a, b, seen) {
    if (Object.is(a, b)) return true;
    if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
    if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
    for (var s = 0; s < seen.length; s++) if (seen[s][0] === a && seen[s][1] === b) return true;
    seen = seen.concat([[a, b]]);
    if (a instanceof Date) return a.getTime() === b.getTime();
    if (a instanceof RegExp) return String(a) === String(b);
    if (a instanceof Error && (a.message !== b.message || a.name !== b.name)) return false;
    // Boxed primitives have no keys of their own to compare: their values are compared, as in Node.
    if ((a instanceof Number || a instanceof String || a instanceof Boolean) && !Object.is(a.valueOf(), b.valueOf())) return false;
    // A data view and a buffer have no elements to compare: their bytes are compared, as in Node.
    if (a instanceof DataView || a instanceof ArrayBuffer) {
      var bytesA = a instanceof DataView ? new Uint8Array(a.buffer, a.byteOffset, a.byteLength) : new Uint8Array(a);
      var bytesB = b instanceof DataView ? new Uint8Array(b.buffer, b.byteOffset, b.byteLength) : new Uint8Array(b);
      if (bytesA.length !== bytesB.length) return false;
      for (var d = 0; d < bytesA.length; d++) if (bytesA[d] !== bytesB[d]) return false;
      return true;
    }
    if (ArrayBuffer.isView(a)) {
      if (a.length !== b.length) return false;
      for (var v = 0; v < a.length; v++) if (!Object.is(a[v], b[v])) return false;
      return true;
    }
    if (a instanceof Map) {
      if (a.size !== b.size) return false;
      var equal = true;
      a.forEach(function (value, key) { if (!b.has(key) || !deepEqual(value, b.get(key), seen)) equal = false; });
      return equal;
    }
    if (a instanceof Set) {
      if (a.size !== b.size) return false;
      var all = true;
      a.forEach(function (value) { if (!b.has(value)) all = false; });
      return all;
    }
    var keysA = Object.keys(a);
    var keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    for (var k = 0; k < keysA.length; k++) {
      var key = keysA[k];
      if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
      if (!deepEqual(a[key], b[key], seen)) return false;
    }
    return true;
  }

  function failWith(message, fallback) {
    if (message instanceof Error) throw message;
    throw AssertionError(message === undefined ? fallback : String(message));
  }

  function matches(error, expected) {
    if (expected === undefined) return true;
    if (typeof expected === 'function') {
      if (expected.prototype !== undefined && error instanceof expected) return true;
      if (Error.isPrototypeOf(expected) || expected === Error) return false;
      return expected(error) === true;
    }
    // As in Node, against the error as a string: "TypeError: message" for an Error.
    if (expected instanceof RegExp) return expected.test(String(error));
    if (typeof expected === 'object' && expected !== null) {
      var keys = Object.keys(expected);
      // As in Node, an Error given as expected is matched on its name and message too, which are not enumerable.
      if (expected instanceof Error) keys = keys.concat(['name', 'message'].filter(function (key) { return keys.indexOf(key) < 0; }));
      for (var i = 0; i < keys.length; i++) {
        var want = expected[keys[i]];
        var got = error === null || error === undefined ? undefined : error[keys[i]];
        if (want instanceof RegExp ? !want.test(String(got)) : !deepEqual(got, want, [])) return false;
      }
      return true;
    }
    return false;
  }

  var assert = function (value, message) { if (!value) failWith(message, 'The expression evaluated to a falsy value: ' + show(value)); };
  assert.ok = assert;
  assert.equal = function (a, b, message) { if (!Object.is(a, b)) failWith(message, 'Expected values to be strictly equal:\n' + show(a) + ' !== ' + show(b)); };
  assert.strictEqual = assert.equal;
  assert.notEqual = function (a, b, message) { if (Object.is(a, b)) failWith(message, 'Expected "actual" to be strictly unequal to: ' + show(b)); };
  assert.notStrictEqual = assert.notEqual;
  assert.deepEqual = function (a, b, message) { if (!deepEqual(a, b, [])) failWith(message, 'Expected values to be strictly deep-equal:\n' + show(a) + '\nshould equal\n' + show(b)); };
  assert.deepStrictEqual = assert.deepEqual;
  assert.notDeepEqual = function (a, b, message) { if (deepEqual(a, b, [])) failWith(message, 'Expected "actual" not to be strictly deep-equal to: ' + show(b)); };
  assert.notDeepStrictEqual = assert.notDeepEqual;
  assert.match = function (text, pattern, message) { if (typeof text !== 'string' || !pattern.test(text)) failWith(message, 'The input did not match the regular expression ' + String(pattern) + '. Input:\n' + show(text)); };
  assert.doesNotMatch = function (text, pattern, message) { if (typeof text !== 'string' || pattern.test(text)) failWith(message, 'The input was expected to not match the regular expression ' + String(pattern) + '. Input:\n' + show(text)); };
  assert.fail = function (message) { failWith(message, 'Failed'); };
  assert.throws = function (run, expected, message) {
    if (typeof expected === 'string') { message = expected; expected = undefined; }
    try { run(); } catch (error) {
      if (!matches(error, expected)) failWith(message, 'The error thrown does not match: ' + show(error && error.message));
      return;
    }
    failWith(message, 'Missing expected exception.');
  };
  assert.doesNotThrow = function (run, message) { try { run(); } catch (error) { failWith(message, 'Got unwanted exception: ' + show(error && error.message)); } };
  assert.rejects = async function (promise, expected, message) {
    if (typeof expected === 'string') { message = expected; expected = undefined; }
    // A function that throws before it returns a promise has not rejected: what it threw is passed on, as in Node.
    var pending = typeof promise === 'function' ? promise() : promise;
    try { await pending; } catch (error) {
      if (!matches(error, expected)) failWith(message, 'The rejection does not match: ' + show(error && error.message));
      return;
    }
    failWith(message, 'Missing expected rejection.');
  };
  assert.doesNotReject = async function (promise, message) {
    var pending = typeof promise === 'function' ? promise() : promise;
    try { await pending; } catch (error) { failWith(message, 'Got unwanted rejection: ' + show(error && error.message)); }
  };
  assert.strict = assert;
  assert.AssertionError = AssertionError;

  // --- node:test ----------------------------------------------------------------------

  var registered = [];
  var prefix = [];
  // How many of the suites being described were skipped or marked todo: the tests in them do not run.
  var skippedSuites = 0;

  function marked(options) {
    return options.skip === true || typeof options.skip === 'string' || options.todo === true || typeof options.todo === 'string';
  }

  function register(name, options, run, skip) {
    if (typeof options === 'function') { run = options; options = {}; }
    if (options === undefined || options === null) options = {};
    var fullName = prefix.concat([String(name)]).join(' > ');
    registered.push({ name: fullName, run: run, skip: skip || skippedSuites > 0 || marked(options) });
  }

  function suite(name, options, body, skip) {
    if (typeof options === 'function') { body = options; options = {}; }
    if (options === undefined || options === null) options = {};
    var skipped = skip || marked(options);
    prefix.push(String(name));
    if (skipped) skippedSuites += 1;
    try {
      var result = body();
      // Tests an async body registers after it awaits would come when no one is collecting them.
      if (result !== null && typeof result === 'object' && typeof result.then === 'function') throw new Error('the suite "' + prefix.join(' > ') + '" has an async body, which is not supported in the sandbox');
    } finally {
      prefix.pop();
      if (skipped) skippedSuites -= 1;
    }
  }

  var test = function (name, options, run) { register(name, options, run, false); };
  test.test = test;
  test.skip = function (name, options, run) { register(name, options, run, true); };
  test.todo = function (name, options, run) { register(name, options, run, true); };
  test.only = test;
  test.it = test;
  test.describe = function (name, options, body) { suite(name, options, body, false); };
  test.describe.skip = function (name, options, body) { suite(name, options, body, true); };
  test.describe.todo = test.describe.skip;
  test.describe.only = test.describe;
  test.suite = test.describe;
  test.before = test.after = test.beforeEach = test.afterEach = function () { throw new Error('hooks of node:test are not supported in the sandbox'); };

  // --- modules --------------------------------------------------------------------------

  // A default import compiles to the module's \`default\`, as Node gives these modules one.
  assert['default'] = assert;
  test['default'] = test;
  var BUILTINS = { 'node:test': test, 'node:assert': assert, 'node:assert/strict': assert };

  // The component directories a package lives in, as packages/<component>/<name> (design D53).
  var COMPONENTS = ['agent', 'sandbox', 'egress', 'providers', 'hosts', 'ui', 'evals'];

  function runner(root) {
    var cache = {};
    var entries = {};

    function entry(name) {
      if (Object.prototype.hasOwnProperty.call(entries, name)) return entries[name];
      for (var i = 0; i < COMPONENTS.length; i++) {
        var path = normalise(root + '/packages/' + COMPONENTS[i] + '/' + name + '/src/index.ts');
        if (hostRead(path).kind === 'Text') return (entries[name] = path);
      }
      throw new Error('cannot import "@fwa/' + name + '": there is no ' + root + '/packages/<component>/' + name + '/src/index.ts');
    }

    function resolve(specifier, from) {
      if (specifier.charAt(0) === '.') return normalise(dirname(from) + '/' + specifier);
      var named = /^@fwa\/([a-z0-9-]+)$/.exec(specifier);
      if (named !== null) return entry(named[1]);
      throw new Error('cannot import "' + specifier + '" in the sandbox: only relative paths, @fwa/<package>, node:test and node:assert are there');
    }

    function load(path) {
      if (Object.prototype.hasOwnProperty.call(cache, path)) return cache[path].exports;
      var read = hostRead(path);
      if (read.kind !== 'Text') throw new Error('cannot import ' + path + ': ' + read.why);
      var output = ts.transpileModule(read.text, {
        // An .mjs or .mts file would stay an ES module, its import statements left for an engine that cannot load them here.
        fileName: path.replace(/\.m([jt]s)$/, '.$1'),
        reportDiagnostics: false,
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, verbatimModuleSyntax: false, esModuleInterop: false, sourceMap: false, inlineSourceMap: false },
      }).outputText;
      var module = { exports: {} };
      cache[path] = module;
      var require = function (specifier) {
        if (Object.prototype.hasOwnProperty.call(BUILTINS, specifier)) return BUILTINS[specifier];
        return load(resolve(specifier, path));
      };
      try {
        var body = new Function('exports', 'require', 'module', '__filename', '__dirname', output + '\n//# sourceURL=' + path);
        body(module.exports, require, module, path, dirname(path));
      } catch (error) {
        // As in Node: a module that threw is forgotten, so the next import of it throws again instead of getting what it made before.
        delete cache[path];
        throw error;
      }
      return module.exports;
    }

    return load;
  }

  // A test that takes a second parameter is given a done callback, as in Node, and ends when it is called.
  function run(body, context) {
    if (typeof body !== 'function' || body.length < 2) return body(context);
    return new Promise(function (resolve, reject) {
      var done = function (error) { if (error === undefined || error === null) resolve(); else reject(error); };
      var returned = body(context, done);
      if (returned !== null && typeof returned === 'object' && typeof returned.then === 'function') reject(new Error('a test that takes a done callback also returned a promise'));
    });
  }

  function describe(error) {
    if (error instanceof Error) return (error.name ? error.name + ': ' : '') + error.message;
    return 'threw ' + show(error);
  }

  return async function (root, files) {
    var load = runner(root);
    var report = [];
    for (var i = 0; i < files.length; i++) {
      registered = [];
      prefix = [];
      skippedSuites = 0;
      var file = { path: files[i], loaded: true, problem: '', tests: [] };
      try {
        load(files[i]);
      } catch (error) {
        file.loaded = false;
        file.problem = describe(error);
      }
      var tests = registered;
      registered = [];
      for (var t = 0; t < tests.length; t++) {
        var entry = tests[t];
        if (entry.skip) { file.tests.push({ name: entry.name, outcome: 'Skipped', message: '' }); continue; }
        // A test that calls t.skip() or t.todo() runs on, as in Node, and is reported as skipped, not as passed.
        var selfSkipped = { skipped: false };
        try {
          var context = { name: entry.name, skip: function () { selfSkipped.skipped = true; }, todo: function () { selfSkipped.skipped = true; }, diagnostic: function () {}, test: function () { throw new Error('subtests are not supported in the sandbox'); } };
          await run(entry.run, context);
          if (registered.length > 0) throw new Error('a test registered further tests while it ran, which is not supported in the sandbox');
          file.tests.push({ name: entry.name, outcome: selfSkipped.skipped ? 'Skipped' : 'Passed', message: '' });
        } catch (error) {
          registered = [];
          file.tests.push({ name: entry.name, outcome: 'Failed', message: describe(error) });
        }
      }
      report.push(file);
    }
    return { revision: ${String(TEST_RUNNER_REVISION)}, files: report };
  };
})();
`;
