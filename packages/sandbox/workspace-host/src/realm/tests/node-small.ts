// The small built-in modules of the test runner (18.3 step 5): node:timers
// and node:timers/promises over the virtual clock, node:tty (nothing is a
// terminal), node:perf_hooks, node:string_decoder and node:console.

/** node:timers. */
export const NODE_TIMERS: string = String.raw`function (require, sandbox) {
  var timers = Object.assign({}, sandbox.timers);
  timers.promises = require('timers/promises');
  return timers;
}`;

/** node:timers/promises. */
export const NODE_TIMERS_PROMISES: string = String.raw`function (require, sandbox) {
  function abortable(options, start) {
    return new Promise(function (resolve, reject) {
      var signal = options && options.signal;
      if (signal && signal.aborted) { reject(abortError(signal)); return; }
      var timer = start(resolve);
      if (options && options.ref === false) timer.unref();
      if (signal) signal.addEventListener('abort', function () { sandbox.timers.clearTimeout(timer); reject(abortError(signal)); }, { once: true });
    });
  }
  function abortError(signal) {
    var error = new Error('The operation was aborted');
    error.name = 'AbortError';
    error.code = 'ABORT_ERR';
    error.cause = signal.reason;
    return error;
  }
  return {
    setTimeout: function (delay, value, options) {
      return abortable(options, function (resolve) { return sandbox.timers.setTimeout(function () { resolve(value); }, delay); });
    },
    setImmediate: function (value, options) {
      return abortable(options, function (resolve) { return sandbox.timers.setImmediate(function () { resolve(value); }); });
    },
    setInterval: function (delay, value) {
      var queue = [];
      var waiting = [];
      var timer = sandbox.timers.setInterval(function () {
        if (waiting.length > 0) waiting.shift()({ value: value, done: false });
        else queue.push(value);
      }, delay);
      var iterator = {
        next: function () {
          if (queue.length > 0) return Promise.resolve({ value: queue.shift(), done: false });
          return new Promise(function (resolve) { waiting.push(resolve); });
        },
        return: function () { sandbox.timers.clearInterval(timer); return Promise.resolve({ value: undefined, done: true }); },
      };
      iterator[Symbol.asyncIterator] = function () { return iterator; };
      return iterator;
    },
    scheduler: {
      wait: function (delay, options) { return abortable(options, function (resolve) { return sandbox.timers.setTimeout(resolve, delay); }); },
      yield: function () { return new Promise(function (resolve) { sandbox.timers.setImmediate(resolve); }); },
    },
  };
}`;

/** node:tty: a test's output is not a terminal. */
export const NODE_TTY: string = String.raw`function (require, sandbox) {
  return {
    isatty: function () { return false; },
    ReadStream: sandbox.unavailable('tty.ReadStream', 'a test run has no terminal'),
    WriteStream: sandbox.unavailable('tty.WriteStream', 'a test run has no terminal'),
  };
}`;

/** node:perf_hooks: performance over the run's clock. */
export const NODE_PERF_HOOKS: string = String.raw`function (require, sandbox) {
  var origin = Date.now();
  var marks = [];
  var performance = {
    timeOrigin: origin,
    now: function () { return Date.now() - origin; },
    mark: function (name, options) {
      var entry = { name: name, entryType: 'mark', startTime: options && options.startTime !== undefined ? options.startTime : Date.now() - origin, duration: 0, detail: options && options.detail !== undefined ? options.detail : null };
      marks.push(entry);
      return entry;
    },
    measure: function (name, start, end) {
      var find = function (mark) { for (var i = marks.length - 1; i >= 0; i--) if (marks[i].name === mark) return marks[i].startTime; return undefined; };
      var from = typeof start === 'string' ? find(start) : start && typeof start === 'object' && start.start !== undefined ? (typeof start.start === 'string' ? find(start.start) : start.start) : 0;
      var to = typeof end === 'string' ? find(end) : start && typeof start === 'object' && start.end !== undefined ? (typeof start.end === 'string' ? find(start.end) : start.end) : Date.now() - origin;
      var entry = { name: name, entryType: 'measure', startTime: from || 0, duration: (to || 0) - (from || 0), detail: null };
      marks.push(entry);
      return entry;
    },
    getEntries: function () { return marks.slice(); },
    getEntriesByName: function (name, type) { return marks.filter(function (m) { return m.name === name && (type === undefined || m.entryType === type); }); },
    getEntriesByType: function (type) { return marks.filter(function (m) { return m.entryType === type; }); },
    clearMarks: function (name) { marks = marks.filter(function (m) { return m.entryType !== 'mark' || (name !== undefined && m.name !== name); }); },
    clearMeasures: function (name) { marks = marks.filter(function (m) { return m.entryType !== 'measure' || (name !== undefined && m.name !== name); }); },
    toJSON: function () { return { timeOrigin: origin }; },
  };
  sandbox.performance = performance;
  return {
    performance: performance,
    PerformanceObserver: sandbox.unavailable('perf_hooks.PerformanceObserver', 'the sandbox does not observe performance entries'),
    monitorEventLoopDelay: sandbox.unavailable('perf_hooks.monitorEventLoopDelay', 'the sandbox\'s event loop is virtual'),
    createHistogram: sandbox.unavailable('perf_hooks.createHistogram', 'the sandbox does not keep histograms'),
    constants: {},
  };
}`;

/** node:string_decoder: text from bytes that may end in the middle of a character. */
export const NODE_STRING_DECODER: string = String.raw`function (require, sandbox) {
  var Buffer = require('buffer').Buffer;
  function StringDecoder(encoding) {
    this.encoding = encoding === undefined ? 'utf8' : String(encoding).toLowerCase().replace('-', '');
    if (!Buffer.isEncoding(this.encoding)) throw sandbox.typeError('ERR_UNKNOWN_ENCODING', 'Unknown encoding: ' + encoding);
    this._rest = new Uint8Array(0);
  }
  // How many bytes at the end of a UTF-8 run belong to a character that is not complete.
  function incomplete(bytes) {
    for (var back = 1; back <= Math.min(3, bytes.length); back++) {
      var b = bytes[bytes.length - back];
      if ((b & 0xc0) === 0x80) continue;
      var need = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : b >= 0xc0 ? 2 : 1;
      return need > back ? back : 0;
    }
    return 0;
  }
  StringDecoder.prototype.write = function (chunk) {
    var bytes = typeof chunk === 'string' ? Buffer.from(chunk, this.encoding) : chunk;
    var all = new Uint8Array(this._rest.length + bytes.length);
    all.set(this._rest);
    all.set(bytes, this._rest.length);
    var keep = 0;
    if (this.encoding === 'utf8') keep = incomplete(all);
    else if (this.encoding === 'utf16le' || this.encoding === 'ucs2') keep = all.length % 2;
    else if (this.encoding === 'base64' || this.encoding === 'base64url') keep = all.length % 3;
    this._rest = all.slice(all.length - keep);
    return Buffer.from(all.subarray(0, all.length - keep)).toString(this.encoding);
  };
  StringDecoder.prototype.end = function (chunk) {
    var text = chunk === undefined ? '' : this.write(chunk);
    var rest = this._rest;
    this._rest = new Uint8Array(0);
    return text + (rest.length > 0 ? Buffer.from(rest).toString(this.encoding) : '');
  };
  return { StringDecoder: StringDecoder };
}`;

/** node:console, and the global console's formatting: util.format, as Node writes it. */
export const NODE_CONSOLE: string = String.raw`function (require, sandbox) {
  var util = require('util');
  var counts = {};
  var timers = {};
  var groups = '';
  function line(write) {
    return function () {
      var text = util.format.apply(null, arguments);
      write(groups === '' ? text + '\n' : text.split('\n').map(function (l) { return groups + l; }).join('\n') + '\n');
    };
  }
  function Console(options) {
    var stdout = options && options.stdout ? options.stdout : options;
    var stderr = options && options.stderr ? options.stderr : stdout;
    var out = stdout && typeof stdout.write === 'function' ? function (text) { stdout.write(text); } : sandbox.writeOut;
    var err = stderr && typeof stderr.write === 'function' ? function (text) { stderr.write(text); } : sandbox.writeErr;
    this.log = line(out);
    this.info = this.log;
    this.debug = this.log;
    this.error = line(err);
    this.warn = this.error;
    this.trace = function () { line(err).apply(null, ['Trace:'].concat(Array.prototype.slice.call(arguments))); };
    this.dir = function (value, options) { out(util.inspect(value, options) + '\n'); };
    this.dirxml = this.log;
    this.table = this.log;
    this.assert = function (value) { if (!value) line(err).apply(null, ['Assertion failed' + (arguments.length > 1 ? ':' : '')].concat(Array.prototype.slice.call(arguments, 1))); };
    this.count = function (label) { var key = label === undefined ? 'default' : String(label); counts[key] = (counts[key] || 0) + 1; out(key + ': ' + counts[key] + '\n'); };
    this.countReset = function (label) { counts[label === undefined ? 'default' : String(label)] = 0; };
    this.group = function () { if (arguments.length > 0) line(out).apply(null, arguments); groups += '  '; };
    this.groupCollapsed = this.group;
    this.groupEnd = function () { groups = groups.slice(2); };
    this.time = function (label) { timers[label === undefined ? 'default' : String(label)] = Date.now(); };
    this.timeEnd = function (label) { var key = label === undefined ? 'default' : String(label); out(key + ': ' + (Date.now() - (timers[key] || Date.now())) + 'ms\n'); delete timers[key]; };
    this.timeLog = function (label) { var key = label === undefined ? 'default' : String(label); out(key + ': ' + (Date.now() - (timers[key] || Date.now())) + 'ms\n'); };
    this.clear = function () {};
    this.profile = this.profileEnd = this.timeStamp = function () {};
  }
  var global = new Console();
  global.Console = Console;
  return global;
}`;
