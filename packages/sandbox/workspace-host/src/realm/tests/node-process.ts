// node:process and node:os in the test runner (18.3 step 5). The process is
// the sandbox's: an empty environment, `node <file>` as its arguments, the
// directory the tests were run from as its working directory, and no other
// processes. `process.exit` ends the test that called it as failed, as the
// process it would end is the test run's. node:os describes the sandbox.

/** A built-in module of the runner: `function (require, sandbox)` returning its exports. */
export const NODE_PROCESS: string = String.raw`function (require, sandbox) {
  var EventEmitter = require('events');
  var process = new EventEmitter();
  var NO_PROCESSES = 'the sandbox has no processes';
  var origin = Date.now();

  function stream(fd, write) {
    var out = new EventEmitter();
    out.fd = fd;
    out.isTTY = false;
    out.writable = true;
    out.columns = 80;
    out.rows = 24;
    out.write = function (chunk, encoding, callback) {
      if (typeof encoding === 'function') callback = encoding;
      write(typeof chunk === 'string' ? chunk : require('buffer').Buffer.from(chunk).toString('utf8'));
      if (typeof callback === 'function') Promise.resolve().then(function () { callback(); });
      return true;
    };
    out.end = function (chunk, encoding, callback) { if (chunk !== undefined && typeof chunk !== 'function') out.write(chunk, encoding); if (typeof chunk === 'function') chunk(); else if (typeof callback === 'function') callback(); };
    out.hasColors = function () { return false; };
    out.getColorDepth = function () { return 1; };
    out.cork = function () {};
    out.uncork = function () {};
    return out;
  }

  process.title = 'node';
  process.version = 'v22.0.0';
  process.versions = { node: '22.0.0', v8: '0.0', uv: '0.0', modules: '127', quickjs: 'sandbox' };
  process.platform = 'linux';
  process.arch = 'wasm32';
  process.pid = 1;
  process.ppid = 0;
  process.execPath = '/usr/bin/node';
  process.execArgv = [];
  process.exitCode = undefined;
  process.release = { name: 'node' };
  process.features = { inspector: false, ipv6: false, tls: false, typescript: false };
  process.config = { variables: {} };
  process.env = {};
  Object.defineProperty(process, 'argv', { get: function () { return sandbox.argv; }, set: function (value) { sandbox.argv = value; }, enumerable: true, configurable: true });
  Object.defineProperty(process, 'argv0', { value: 'node', enumerable: true });
  process.cwd = function () { return sandbox.cwd(); };
  process.chdir = sandbox.unavailable('process.chdir', 'the working directory of a test run is where it was run from');
  process.umask = function () { return 0o022; };
  process.getuid = function () { return 0; };
  process.getgid = function () { return 0; };
  process.geteuid = function () { return 0; };
  process.getegid = function () { return 0; };
  process.nextTick = function (callback) {
    var args = Array.prototype.slice.call(arguments, 1);
    sandbox.queueMicrotask(function () { callback.apply(null, args); });
  };
  process.exit = function (code) {
    var status = code === undefined ? (process.exitCode === undefined ? 0 : process.exitCode) : code;
    var error = new Error('process.exit(' + status + ') was called: it would end the whole test run, so the test that called it fails');
    error.code = 'ERR_PROCESS_EXIT';
    throw error;
  };
  process.reallyExit = process.exit;
  process.abort = sandbox.unavailable('process.abort', NO_PROCESSES);
  process.kill = sandbox.unavailable('process.kill', NO_PROCESSES);
  process.send = undefined;
  process.connected = false;
  process.hrtime = function (previous) {
    var now = Date.now() - origin;
    var seconds = Math.floor(now / 1000);
    var nanos = (now % 1000) * 1e6;
    if (previous === undefined) return [seconds, nanos];
    var ds = seconds - previous[0];
    var dn = nanos - previous[1];
    if (dn < 0) { ds -= 1; dn += 1e9; }
    return [ds, dn];
  };
  process.hrtime.bigint = function () { return BigInt(Date.now() - origin) * 1000000n; };
  process.uptime = function () { return (Date.now() - origin) / 1000; };
  process.memoryUsage = function () { return { rss: 0, heapTotal: 0, heapUsed: 0, external: 0, arrayBuffers: 0 }; };
  process.memoryUsage.rss = function () { return 0; };
  process.cpuUsage = function () { return { user: 0, system: 0 }; };
  process.resourceUsage = sandbox.unavailable('process.resourceUsage', NO_PROCESSES);
  process.emitWarning = function (warning, type, code) {
    var options = type !== null && typeof type === 'object' ? type : { type: type, code: code };
    var name = warning instanceof Error ? warning.name : options.type || 'Warning';
    var message = warning instanceof Error ? warning.message : String(warning);
    var error = warning instanceof Error ? warning : Object.assign(new Error(message), { name: name, code: options.code });
    if (process.listenerCount('warning') > 0) process.emit('warning', error);
    sandbox.writeErr('(node:1) ' + (options.code ? '[' + options.code + '] ' : '') + name + ': ' + message + '\n');
  };
  process.stdout = stream(1, function (text) { sandbox.writeOut(text); });
  process.stderr = stream(2, function (text) { sandbox.writeErr(text); });
  process.stdin = new EventEmitter();
  process.stdin.isTTY = false;
  process.stdin.fd = 0;
  process.stdin.read = sandbox.unavailable('process.stdin', 'a test run has no input');
  process.stdin.setEncoding = function () { return process.stdin; };
  process.binding = sandbox.unavailable('process.binding', 'the sandbox has no native bindings');
  process.dlopen = sandbox.unavailable('process.dlopen', 'the sandbox has no native addons');
  process.getBuiltinModule = function (name) {
    var bare = sandbox.builtinName(name);
    return bare === undefined ? undefined : sandbox.builtin(bare);
  };
  process.allowedNodeEnvironmentFlags = new Set();
  process.report = { getReport: sandbox.unavailable('process.report.getReport', NO_PROCESSES) };
  process.setUncaughtExceptionCaptureCallback = sandbox.unavailable('process.setUncaughtExceptionCaptureCallback', 'the test runner handles uncaught errors');
  process.hasUncaughtExceptionCaptureCallback = function () { return false; };
  process.setSourceMapsEnabled = function () {};
  sandbox.uncaughtListeners = function () { return process.listeners('uncaughtException'); };
  sandbox.process = process;
  return process;
}`;

/** node:os: the sandbox, as an operating system. */
export const NODE_OS: string = String.raw`function (require, sandbox) {
  var SANDBOX = 'the sandbox (QuickJS in WebAssembly)';
  var cpu = { model: SANDBOX, speed: 0, times: { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 } };
  return {
    EOL: '\n',
    devNull: '/dev/null',
    platform: function () { return 'linux'; },
    type: function () { return 'Linux'; },
    release: function () { return '0.0.0-sandbox'; },
    version: function () { return SANDBOX; },
    machine: function () { return 'wasm32'; },
    arch: function () { return 'wasm32'; },
    endianness: function () { return 'LE'; },
    hostname: function () { return 'sandbox'; },
    homedir: function () { return '/home/sandbox'; },
    tmpdir: function () { return '/tmp'; },
    cpus: function () { return [cpu]; },
    availableParallelism: function () { return 1; },
    loadavg: function () { return [0, 0, 0]; },
    uptime: function () { return 0; },
    totalmem: function () { return 0; },
    freemem: function () { return 0; },
    networkInterfaces: function () { return {}; },
    userInfo: function () { return { uid: 0, gid: 0, username: 'sandbox', homedir: '/home/sandbox', shell: null }; },
    getPriority: function () { return 0; },
    setPriority: sandbox.unavailable('os.setPriority', 'the sandbox has no processes'),
    constants: { signals: {}, errno: {}, priority: {} },
  };
}`;
