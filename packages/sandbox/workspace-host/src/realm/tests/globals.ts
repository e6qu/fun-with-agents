// Node's globals for the test runner (18.3 step 5): Buffer, process, the
// timers, queueMicrotask, structuredClone, TextEncoder and TextDecoder, URL,
// atob and btoa, performance, crypto, AbortController, EventTarget and the
// console, each made when a test first reaches for it. node:module is here
// too, for createRequire.
//
// What a test file sets on the global object is taken away before the next
// file runs, as each file runs in its own process in Node.

/** An expression: `function (sandbox)` that returns `{ install, snapshot, restore }`. */
export const GLOBALS: string = String.raw`function (sandbox) {
  // --- DOMException, AbortController and AbortSignal -------------------------------------

  var CODES = { IndexSizeError: 1, InvalidCharacterError: 5, NotFoundError: 8, NotSupportedError: 9, InvalidStateError: 11, SyntaxError: 12, InvalidAccessError: 15, TimeoutError: 23, DataCloneError: 25, AbortError: 20 };
  function DOMException(message, options) {
    var error = new Error(message === undefined ? '' : String(message));
    Object.setPrototypeOf(error, DOMException.prototype);
    var name = typeof options === 'string' ? options : options && options.name !== undefined ? options.name : 'Error';
    Object.defineProperty(error, 'name', { value: name, configurable: true, writable: true });
    Object.defineProperty(error, 'code', { value: CODES[name] || 0, configurable: true });
    if (options && typeof options === 'object' && 'cause' in options) error.cause = options.cause;
    return error;
  }
  DOMException.prototype = Object.create(Error.prototype);
  DOMException.prototype.constructor = DOMException;
  sandbox.DOMException = DOMException;
  Object.keys(CODES).forEach(function (name) { DOMException[name.replace(/([a-z])([A-Z])/g, '$1_$2').toUpperCase().replace('_ERROR', '_ERR')] = CODES[name]; });

  function events() { return sandbox.builtin('events'); }
  var AbortSignal;
  var AbortController;
  function makeAbort() {
    if (AbortSignal !== undefined) return;
    var EventTarget = events().EventTarget;
    var Event = events().Event;
    AbortSignal = function AbortSignal() { throw new TypeError('Illegal constructor: use new AbortController().signal'); };
    AbortSignal.prototype = Object.create(EventTarget.prototype);
    AbortSignal.prototype.constructor = AbortSignal;
    AbortSignal.prototype.throwIfAborted = function () { if (this.aborted) throw this.reason; };
    function fresh() {
      var signal = Object.create(AbortSignal.prototype);
      EventTarget.call(signal);
      signal.aborted = false;
      signal.reason = undefined;
      signal.onabort = null;
      return signal;
    }
    function abort(signal, reason) {
      if (signal.aborted) return;
      signal.aborted = true;
      signal.reason = reason === undefined ? DOMException('This operation was aborted', 'AbortError') : reason;
      var event = new Event('abort');
      if (typeof signal.onabort === 'function') { try { signal.onabort.call(signal, event); } catch (error) { sandbox.uncaught(error); } }
      signal.dispatchEvent(event);
    }
    AbortSignal.abort = function (reason) { var signal = fresh(); abort(signal, reason); return signal; };
    AbortSignal.timeout = function (ms) {
      var signal = fresh();
      sandbox.timers.setTimeout(function () { abort(signal, DOMException('The operation was aborted due to timeout', 'TimeoutError')); }, ms).unref();
      return signal;
    };
    AbortSignal.any = function (signals) {
      var signal = fresh();
      for (var i = 0; i < signals.length; i++) if (signals[i].aborted) { abort(signal, signals[i].reason); return signal; }
      signals.forEach(function (each) { each.addEventListener('abort', function () { abort(signal, each.reason); }, { once: true }); });
      return signal;
    };
    AbortController = function AbortController() { this.signal = fresh(); };
    AbortController.prototype.abort = function (reason) { abort(this.signal, reason); };
  }
  sandbox.newSignal = function () { makeAbort(); return new AbortController().signal; };

  // --- structuredClone -----------------------------------------------------------------------

  function structuredClone(value, options) {
    if (options && options.transfer && options.transfer.length > 0) throw sandbox.notInSandbox('structuredClone with transfer', 'the sandbox has no other realm to transfer to');
    var seen = new Map();
    function clone(v) {
      if (v === null || (typeof v !== 'object' && typeof v !== 'function' && typeof v !== 'symbol')) return v;
      if (typeof v === 'function' || typeof v === 'symbol') throw DOMException((typeof v === 'function' ? String(v).slice(0, 40) : String(v)) + ' could not be cloned.', 'DataCloneError');
      if (seen.has(v)) return seen.get(v);
      var out;
      if (v instanceof Date) out = new Date(v.getTime());
      else if (v instanceof RegExp) out = new RegExp(v.source, v.flags);
      else if (v instanceof Boolean || v instanceof Number || v instanceof String) out = Object(v.valueOf());
      else if (v instanceof ArrayBuffer) out = v.slice(0);
      else if (ArrayBuffer.isView(v)) {
        var buffer = clone(v.buffer);
        out = v instanceof DataView ? new DataView(buffer, v.byteOffset, v.byteLength) : new (Object.getPrototypeOf(Object.getPrototypeOf(v)) === Uint8Array.prototype ? Uint8Array : v.constructor)(buffer, v.byteOffset, v.length);
      } else if (v instanceof Map) { out = new Map(); seen.set(v, out); v.forEach(function (item, key) { out.set(clone(key), clone(item)); }); return out; }
      else if (v instanceof Set) { out = new Set(); seen.set(v, out); v.forEach(function (item) { out.add(clone(item)); }); return out; }
      else if (v instanceof Error) {
        var Kind = [EvalError, RangeError, ReferenceError, SyntaxError, TypeError, URIError].filter(function (K) { return v.name === K.name; })[0] || Error;
        out = new Kind(v.message);
        if ('cause' in v) out.cause = clone(v.cause);
        if (v.stack !== undefined) out.stack = v.stack;
      } else if (Array.isArray(v)) {
        out = new Array(v.length);
        seen.set(v, out);
        Object.keys(v).forEach(function (key) { out[key] = clone(v[key]); });
        return out;
      } else {
        var tag = Object.prototype.toString.call(v);
        if (tag !== '[object Object]' && tag !== '[object Arguments]') throw DOMException(tag.slice(8, -1) + ' object could not be cloned.', 'DataCloneError');
        out = {};
        seen.set(v, out);
        Object.keys(v).forEach(function (key) { out[key] = clone(v[key]); });
        return out;
      }
      seen.set(v, out);
      return out;
    }
    return clone(value);
  }

  // --- node:module ------------------------------------------------------------------------------

  sandbox.define('module', function (require, sandbox) {
    function Module() { throw sandbox.notInSandbox('new Module()', 'the test runner makes modules itself'); }
    var url = require('url');
    Module.createRequire = function (from) {
      var path = typeof from === 'string' && from.indexOf('file:') === 0 ? url.fileURLToPath(from) : from instanceof URL ? url.fileURLToPath(from) : String(from);
      return sandbox.loader().requireFrom(path);
    };
    Module.builtinModules = sandbox.builtinNames().filter(function (name) { return name !== 'test'; }).sort();
    Module.isBuiltin = function (name) { return sandbox.builtinName(String(name)) !== undefined; };
    Module.register = sandbox.unavailable('module.register()', 'the sandbox has no module hooks');
    Module.registerHooks = Module.register;
    Module.syncBuiltinESMExports = function () {};
    Module.findSourceMap = function () { return undefined; };
    Module.enableCompileCache = function () { return { status: 0 }; };
    Module.Module = Module;
    return Module;
  });

  // --- installing them -------------------------------------------------------------------------

  var made = {};
  function lazy(name, make) {
    var getter = function () {
      if (!Object.prototype.hasOwnProperty.call(made, name)) made[name] = make();
      var value = made[name];
      Object.defineProperty(globalThis, name, { configurable: true, enumerable: false, writable: true, value: value });
      return value;
    };
    getter.lazyName = name;
    Object.defineProperty(globalThis, name, {
      configurable: true,
      enumerable: false,
      get: getter,
      set: function (value) { Object.defineProperty(globalThis, name, { configurable: true, enumerable: false, writable: true, value: value }); },
    });
  }
  function value(name, v) { Object.defineProperty(globalThis, name, { configurable: true, enumerable: false, writable: true, value: v }); }

  // V8's Error.captureStackTrace, which much of npm calls in its error classes: here it
  // gives the object the engine's stack of the call, under its own first line.
  function captureStackTrace(target) {
    if (target === null || (typeof target !== 'object' && typeof target !== 'function')) throw new TypeError('Error.captureStackTrace: the target must be an object');
    var trace = String(new Error().stack || '').split('\n').slice(1).join('\n');
    var head = target instanceof Error ? Error.prototype.toString.call(target) : 'Error';
    Object.defineProperty(target, 'stack', { configurable: true, writable: true, enumerable: false, value: head + (trace === '' ? '' : '\n' + trace) });
  }

  function install() {
    if (typeof Error.captureStackTrace !== 'function') Object.defineProperty(Error, 'captureStackTrace', { configurable: true, writable: true, enumerable: false, value: captureStackTrace });
    if (Error.stackTraceLimit === undefined) Error.stackTraceLimit = 10;
    value('global', globalThis);
    value('setTimeout', sandbox.timers.setTimeout);
    value('setInterval', sandbox.timers.setInterval);
    value('setImmediate', sandbox.timers.setImmediate);
    value('clearTimeout', sandbox.timers.clearTimeout);
    value('clearInterval', sandbox.timers.clearInterval);
    value('clearImmediate', sandbox.timers.clearImmediate);
    value('queueMicrotask', sandbox.queueMicrotask);
    value('structuredClone', structuredClone);
    value('TextEncoder', sandbox.TextEncoder);
    value('TextDecoder', sandbox.TextDecoder);
    value('DOMException', DOMException);
    lazy('Buffer', function () { return sandbox.builtin('buffer').Buffer; });
    lazy('atob', function () { return sandbox.builtin('buffer').atob; });
    lazy('btoa', function () { return sandbox.builtin('buffer').btoa; });
    lazy('process', function () { return sandbox.builtin('process'); });
    lazy('URL', function () { return sandbox.builtin('url').URL; });
    lazy('URLSearchParams', function () { return sandbox.builtin('url').URLSearchParams; });
    lazy('performance', function () { sandbox.builtin('perf_hooks'); return sandbox.performance; });
    lazy('crypto', function () { sandbox.builtin('crypto'); return sandbox.webcrypto; });
    lazy('EventTarget', function () { return events().EventTarget; });
    lazy('Event', function () { return events().Event; });
    lazy('CustomEvent', function () { return events().CustomEvent; });
    lazy('AbortController', function () { makeAbort(); return AbortController; });
    lazy('AbortSignal', function () { makeAbort(); return AbortSignal; });
    lazy('console', function () { return sandbox.builtin('console'); });
  }

  // What the global object has before a file runs, to put back after it.
  function snapshot() {
    var kept = {};
    Reflect.ownKeys(globalThis).forEach(function (key) { kept[typeof key === 'symbol' ? key.toString() : key] = { key: key, descriptor: Object.getOwnPropertyDescriptor(globalThis, key) }; });
    return kept;
  }
  function restore(kept) {
    Reflect.ownKeys(globalThis).forEach(function (key) {
      var id = typeof key === 'symbol' ? key.toString() : key;
      var now = Object.getOwnPropertyDescriptor(globalThis, key);
      if (!Object.prototype.hasOwnProperty.call(kept, id)) {
        if (now.configurable) delete globalThis[key];
        return;
      }
      var before = kept[id].descriptor;
      if (now.value !== before.value || now.get !== before.get || now.set !== before.set) {
        // A global made on first use is the same object either way.
        if (before.get !== undefined && before.get.lazyName !== undefined && now.get === undefined && now.value === made[before.get.lazyName]) return;
        if (now.configurable) Object.defineProperty(globalThis, key, before);
        else if (now.writable) globalThis[key] = before.value;
      }
    });
    Object.keys(kept).forEach(function (id) {
      var entry = kept[id];
      if (!Object.prototype.hasOwnProperty.call(globalThis, entry.key)) Object.defineProperty(globalThis, entry.key, entry.descriptor);
    });
  }

  return { install: install, snapshot: snapshot, restore: restore };
}`;
