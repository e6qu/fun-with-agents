// What every part of the test runner (18.3 step 5) shares inside the engine:
// the host calls, Node's kinds of errors, the built-in modules by name, the
// virtual clock and its timers, and the output a test writes.
//
// The clock is virtual. A timer does not wait: when nothing else can run, the
// host asks for the next timer, moves the run's clock to it and fires it, so a
// test that sleeps a second takes no time and the same run is the same every
// time. A timer that is unref'd does not keep the run going, as in Node.

/** An expression that evaluates to the `sandbox` object the modules are given. */
export const SANDBOX_CORE: string = String.raw`(function () {
  var sandbox = {};

  // --- host calls -----------------------------------------------------------------

  sandbox.call = function (name, args) {
    return JSON.parse(__hostCallSync(name, JSON.stringify(args)));
  };

  // --- errors -------------------------------------------------------------------------

  sandbox.describeType = function (value) {
    if (value === null) return 'null';
    if (value === undefined) return 'undefined';
    if (typeof value === 'function') return 'function ' + (value.name || '<anonymous>');
    if (typeof value === 'object') return value.constructor && value.constructor.name ? 'an instance of ' + value.constructor.name : 'an object';
    var shown = typeof value === 'string' ? JSON.stringify(value.length > 28 ? value.slice(0, 25) + '...' : value) : String(value);
    return 'type ' + typeof value + ' (' + shown + ')';
  };
  sandbox.coded = function (Kind, code, message) {
    var error = new Kind(message);
    error.code = code;
    return error;
  };
  sandbox.typeError = function (code, message) { return sandbox.coded(TypeError, code, message); };
  sandbox.rangeError = function (code, message) { return sandbox.coded(RangeError, code, message); };
  var SYSTEM_MESSAGES = {
    ENOENT: 'no such file or directory', EISDIR: 'illegal operation on a directory', ENOTDIR: 'not a directory',
    EEXIST: 'file already exists', ENOTEMPTY: 'directory not empty', EROFS: 'read-only file system',
    EFBIG: 'file too large', EINVAL: 'invalid argument', EILSEQ: 'illegal byte sequence', EACCES: 'permission denied',
  };
  var ERRNO = { ENOENT: -2, EISDIR: -21, ENOTDIR: -20, EEXIST: -17, ENOTEMPTY: -39, EROFS: -30, EFBIG: -27, EINVAL: -22, EILSEQ: -84, EACCES: -13 };
  // An error as Node's file system gives one: "ENOENT: no such file or directory, open '/a'".
  sandbox.systemError = function (code, syscall, path, dest) {
    var error = new Error(code + ': ' + (SYSTEM_MESSAGES[code] || 'failed') + ', ' + syscall + " '" + path + "'" + (dest === undefined ? '' : " -> '" + dest + "'"));
    error.errno = ERRNO[code] === undefined ? -1 : ERRNO[code];
    error.code = code;
    error.syscall = syscall;
    error.path = path;
    if (dest !== undefined) error.dest = dest;
    return error;
  };
  // What a test reaches for that the sandbox does not have. It is never a silent no-op.
  sandbox.notInSandbox = function (what, why) {
    return sandbox.coded(Error, 'ERR_NOT_IN_SANDBOX', what + ' is not available in the sandbox: ' + why);
  };
  sandbox.unavailable = function (what, why) {
    return function () { throw sandbox.notInSandbox(what, why); };
  };

  // --- text -----------------------------------------------------------------------------
  // UTF-8 only. A fatal decoder throws on bytes that are not UTF-8.

  function TextEncoder() {}
  TextEncoder.prototype.encode = function (text) {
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
  TextEncoder.prototype.encodeInto = function (text, into) {
    var bytes = this.encode(text);
    var written = Math.min(bytes.length, into.length);
    // A character is not cut in two: the copy stops before a lead byte whose sequence does not fit.
    while (written < bytes.length && written > 0 && (bytes[written] & 0xc0) === 0x80) written--;
    into.set(bytes.subarray(0, written));
    var read = new TextDecoder().decode(bytes.subarray(0, written)).length;
    return { read: read, written: written };
  };
  TextEncoder.prototype.encoding = 'utf-8';

  function TextDecoder(label, options) {
    if (label !== undefined && String(label).toLowerCase().replace('-', '') !== 'utf8') throw sandbox.rangeError('ERR_ENCODING_NOT_SUPPORTED', 'The "' + label + '" encoding is not supported in the sandbox, which decodes UTF-8 only');
    this.fatal = options !== undefined && options !== null && options.fatal === true;
    this.ignoreBOM = options !== undefined && options !== null && options.ignoreBOM === true;
    this.encoding = 'utf-8';
  }
  TextDecoder.prototype.decode = function (input) {
    var bytes = input === undefined ? new Uint8Array(0) : input instanceof Uint8Array ? input : ArrayBuffer.isView(input) ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength) : new Uint8Array(input);
    var fatal = this.fatal;
    var parts = [];
    var out = '';
    var bad = function () { if (fatal) throw sandbox.typeError('ERR_ENCODING_INVALID_ENCODED_DATA', 'The encoded data was not valid for encoding utf-8'); out += '�'; };
    var i = 0;
    if (!this.ignoreBOM && bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) i = 3;
    while (i < bytes.length) {
      if (out.length > 8192) { parts.push(out); out = ''; }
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
    parts.push(out);
    return parts.join('');
  };
  sandbox.TextEncoder = TextEncoder;
  sandbox.TextDecoder = TextDecoder;
  sandbox.utf8 = function (text) { return TextEncoder.prototype.encode(text); };
  sandbox.fromUtf8 = function (bytes) { return new TextDecoder().decode(bytes); };

  var ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  // Both build their result in blocks, not a value per character, so a test may encode megabytes.
  var BLOCK = 24576;
  var LETTERS = [];
  var INDEX = {};
  for (var letter = 0; letter < 64; letter++) { LETTERS.push(ALPHABET.charCodeAt(letter)); INDEX[ALPHABET.charCodeAt(letter)] = letter; }
  INDEX[45] = 62;
  INDEX[95] = 63;
  sandbox.toBase64 = function (bytes, url) {
    var plus = url ? 45 : 43;
    var slash = url ? 95 : 47;
    var code = function (six) { return six === 62 ? plus : six === 63 ? slash : LETTERS[six]; };
    var parts = [];
    var codes = [];
    for (var i = 0; i < bytes.length; i += 3) {
      var n = (bytes[i] << 16) | ((i + 1 < bytes.length ? bytes[i + 1] : 0) << 8) | (i + 2 < bytes.length ? bytes[i + 2] : 0);
      codes.push(code((n >> 18) & 63), code((n >> 12) & 63));
      if (i + 1 < bytes.length) codes.push(code((n >> 6) & 63));
      else if (!url) codes.push(61);
      if (i + 2 < bytes.length) codes.push(code(n & 63));
      else if (!url) codes.push(61);
      if (codes.length >= BLOCK) { parts.push(String.fromCharCode.apply(null, codes)); codes = []; }
    }
    parts.push(String.fromCharCode.apply(null, codes));
    return parts.join('');
  };
  // As Node decodes base64: either alphabet, padding optional, and it stops at the first character outside them.
  sandbox.fromBase64 = function (text) {
    var out = new Uint8Array(Math.ceil(text.length * 3 / 4));
    var length = 0;
    var bits = 0;
    var value = 0;
    for (var i = 0; i < text.length; i++) {
      var c = text.charCodeAt(i);
      if (c === 61) break;
      var index = INDEX[c];
      if (index === undefined) { if (/\s/.test(text.charAt(i))) continue; break; }
      value = ((value << 6) | index) & 0xffffff;
      bits += 6;
      if (bits >= 8) { bits -= 8; out[length++] = (value >> bits) & 0xff; }
    }
    return out.slice(0, length);
  };

  // --- built-in modules -------------------------------------------------------------

  var factories = {};
  var made = {};
  var unavailableModules = {};
  // A factory is function (require, sandbox), with require giving the other built-ins by name.
  sandbox.define = function (name, factory) { factories[name] = factory; };
  sandbox.refuse = function (names, why) { names.forEach(function (name) { unavailableModules[name] = why; }); };
  sandbox.builtinNames = function () { return Object.keys(factories).concat(Object.keys(unavailableModules)); };
  // The bare name of a built-in, or undefined. node:test is there only by its prefixed name, as in Node.
  sandbox.builtinName = function (specifier) {
    var bare = specifier.indexOf('node:') === 0 ? specifier.slice(5) : specifier;
    if (bare === 'test' && specifier === 'test') return undefined;
    if (Object.prototype.hasOwnProperty.call(factories, bare) || Object.prototype.hasOwnProperty.call(unavailableModules, bare)) return bare;
    return undefined;
  };
  sandbox.builtin = function (name) {
    if (Object.prototype.hasOwnProperty.call(made, name)) return made[name];
    if (Object.prototype.hasOwnProperty.call(unavailableModules, name)) {
      throw sandbox.coded(Error, 'ERR_NOT_IN_SANDBOX', 'cannot import "node:' + name + '" in the sandbox: ' + unavailableModules[name]);
    }
    if (!Object.prototype.hasOwnProperty.call(factories, name)) throw new Error('the sandbox has no built-in module ' + name);
    var exports = factories[name](sandbox.builtin, sandbox);
    made[name] = exports;
    return exports;
  };

  // --- where a run is -----------------------------------------------------------------

  sandbox.root = '/';
  sandbox.cwd = function () { return sandbox.root; };
  sandbox.argv = ['node'];
  sandbox.file = '';

  // --- the virtual clock and its timers -----------------------------------------------

  var clock = 0;
  var sequence = 0;
  var timers = [];
  sandbox.clock = function () { return clock; };

  function Timeout(callback, args, delay, repeat) {
    sequence += 1;
    this._id = sequence;
    this._callback = callback;
    this._args = args;
    this._delay = delay;
    this._repeat = repeat;
    this._at = clock + delay;
    this._ref = true;
    this._live = true;
  }
  Timeout.prototype.ref = function () { this._ref = true; return this; };
  Timeout.prototype.unref = function () { this._ref = false; return this; };
  Timeout.prototype.hasRef = function () { return this._ref; };
  Timeout.prototype.refresh = function () { if (this._live) this._at = clock + this._delay; return this; };
  Timeout.prototype.close = function () { clear(this); return this; };
  Timeout.prototype[Symbol.toPrimitive] = function () { return this._id; };

  function clampDelay(delay) {
    var ms = Number(delay);
    // As in Node: a delay that is not a number, under 1, or over 2^31-1 ms is 1 ms.
    return !(ms >= 1 && ms <= 2147483647) ? 1 : Math.floor(ms);
  }
  function schedule(callback, delay, args, repeat, kind) {
    if (typeof callback !== 'function') throw sandbox.typeError('ERR_INVALID_ARG_TYPE', 'The "callback" argument must be of type function. Received ' + sandbox.describeType(callback));
    var timer = new Timeout(callback, args, delay, repeat);
    timer._kind = kind;
    timers.push(timer);
    return timer;
  }
  function clear(timer) {
    if (timer === undefined || timer === null) return;
    for (var i = 0; i < timers.length; i++) {
      var t = timers[i];
      if (t === timer || t._id === timer || (typeof timer === 'string' && String(t._id) === timer)) { t._live = false; timers.splice(i, 1); return; }
    }
  }
  function Immediate() {}
  sandbox.timers = {
    setTimeout: function (callback, delay) { return schedule(callback, clampDelay(delay), Array.prototype.slice.call(arguments, 2), false, 'timeout'); },
    setInterval: function (callback, delay) { return schedule(callback, clampDelay(delay), Array.prototype.slice.call(arguments, 2), true, 'timeout'); },
    setImmediate: function (callback) {
      var timer = schedule(callback, 0, Array.prototype.slice.call(arguments, 1), false, 'immediate');
      Object.setPrototypeOf(timer, Object.assign(Object.create(Timeout.prototype), { constructor: Immediate }));
      return timer;
    },
    clearTimeout: clear,
    clearInterval: clear,
    clearImmediate: clear,
  };
  // The earliest live timer: by time, then by when it was set.
  function next(refOnly) {
    var best;
    for (var i = 0; i < timers.length; i++) {
      var t = timers[i];
      if (refOnly && !t._ref) continue;
      if (best === undefined || t._at < best._at || (t._at === best._at && t._id < best._id)) best = t;
    }
    return best;
  }
  // How many ms the clock moves to reach the next timer that keeps the run going, or null if none does.
  sandbox.nextTimer = function () {
    var timer = next(true);
    if (timer === undefined) return null;
    return Math.max(0, timer._at - clock);
  };
  // Fires the earliest timer, which may be an unref'd one that comes first. The host has moved its clock already.
  sandbox.fireTimer = function () {
    var timer = next(false);
    if (timer === undefined) return false;
    if (timer._at > clock) clock = timer._at;
    if (timer._repeat) {
      sequence += 1;
      timer._id = sequence;
      timer._at = clock + timer._delay;
    } else {
      clear(timer);
    }
    try {
      timer._callback.apply(timer, timer._args);
    } catch (error) {
      sandbox.uncaught(error);
    }
    return true;
  };
  // Between files: what one file left set does not fire in the next.
  sandbox.clearTimers = function () {
    timers.forEach(function (t) { t._live = false; });
    timers = [];
  };

  // --- what goes wrong outside a test ---------------------------------------------------

  // Set by the runner: fails what is running with an error nothing caught. Then process listeners.
  sandbox.onUncaught = function (error) { throw error; };
  sandbox.uncaughtListeners = function () { return []; };
  sandbox.uncaught = function (error) {
    var listeners = sandbox.uncaughtListeners();
    if (listeners.length > 0) {
      listeners.forEach(function (listener) { listener(error, 'uncaughtException'); });
      return;
    }
    sandbox.onUncaught(error);
  };
  sandbox.queueMicrotask = function (callback) {
    if (typeof callback !== 'function') throw sandbox.typeError('ERR_INVALID_ARG_TYPE', 'The "callback" argument must be of type function. Received ' + sandbox.describeType(callback));
    Promise.resolve().then(function () {
      try { callback(); } catch (error) { sandbox.uncaught(error); }
    });
  };

  // --- output ---------------------------------------------------------------------------
  // The engine writes whole lines; what a test writes is kept until its line ends.

  var rawLog = console.log;
  var rawError = console.error;
  var pending = { out: '', err: '' };
  function writer(which, raw) {
    return function (text) {
      pending[which] += text;
      var cut = pending[which].lastIndexOf('\n');
      if (cut < 0) return;
      var lines = pending[which].slice(0, cut);
      pending[which] = pending[which].slice(cut + 1);
      raw.call(console, lines);
    };
  }
  sandbox.writeOut = writer('out', rawLog);
  sandbox.writeErr = writer('err', rawError);
  sandbox.flushOutput = function () {
    if (pending.out !== '') { rawLog.call(console, pending.out); pending.out = ''; }
    if (pending.err !== '') { rawError.call(console, pending.err); pending.err = ''; }
  };

  return sandbox;
})()`;
