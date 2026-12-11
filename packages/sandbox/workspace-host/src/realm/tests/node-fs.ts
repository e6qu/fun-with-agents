// node:fs and node:fs/promises in the test runner (18.3 step 5): whole-file
// reads and writes, stat, readdir, mkdir, rm, rename, copy and exists on the
// workspace, through the runner's host calls and so with the caller's path
// rules. A relative path is relative to `process.cwd()`. The workspace has no
// file descriptors, links, permissions to change, streams or watchers: each of
// those says it is not available in the sandbox.

/** A built-in module of the runner: `function (require, sandbox)` returning its exports. */
export const NODE_FS: string = String.raw`function (require, sandbox) {
  var path = require('path');
  var Buffer = require('buffer').Buffer;

  function toPath(value, name) {
    if (typeof value === 'string') return path.resolve(value);
    if (value instanceof Uint8Array) return path.resolve(sandbox.fromUtf8(value));
    if (value !== null && typeof value === 'object' && typeof value.href === 'string' && value.protocol !== undefined) {
      if (value.protocol !== 'file:') throw sandbox.typeError('ERR_INVALID_URL_SCHEME', 'The URL must be of scheme file');
      return path.resolve(require('url').fileURLToPath(value));
    }
    if (typeof value === 'number') throw sandbox.notInSandbox('a file descriptor', 'the sandbox\'s node:fs reads and writes whole files by their paths');
    throw sandbox.typeError('ERR_INVALID_ARG_TYPE', 'The "' + (name || 'path') + '" argument must be of type string or an instance of Buffer or URL. Received ' + sandbox.describeType(value));
  }
  function host(name, args, syscall, at, dest) {
    var answer = sandbox.call(name, args);
    if (answer.kind === 'Error') throw sandbox.systemError(answer.code, syscall, at, dest);
    return answer;
  }
  function changed() { sandbox.fileChanged(); }
  function encodingOf(options) {
    if (typeof options === 'string') return options;
    if (options !== null && typeof options === 'object' && typeof options.encoding === 'string') return options.encoding;
    return null;
  }
  function flagOf(options, fallback) {
    var flag = options !== null && typeof options === 'object' && typeof options.flag === 'string' ? options.flag : fallback;
    var simple = flag.replace('+', '').replace('s', '');
    if (!/^[aw]x?$/.test(simple)) throw sandbox.notInSandbox('the flag "' + flag + '"', 'the sandbox writes files whole (w, wx) or appends to them (a, ax)');
    return simple;
  }

  // --- stats and entries -----------------------------------------------------------

  function Stats(info) {
    var type = info.kind === 'Directory' ? 0o040000 : 0o100000;
    this.dev = 0; this.ino = 0; this.mode = type | info.mode; this.nlink = 1; this.uid = 0; this.gid = 0; this.rdev = 0;
    this.size = info.size; this.blksize = 4096; this.blocks = Math.ceil(info.size / 512);
    this.atimeMs = this.mtimeMs = this.ctimeMs = this.birthtimeMs = info.mtimeMs;
    this.atime = new Date(info.mtimeMs); this.mtime = new Date(info.mtimeMs); this.ctime = new Date(info.mtimeMs); this.birthtime = new Date(info.mtimeMs);
  }
  Stats.prototype.isFile = function () { return (this.mode & 0o170000) === 0o100000; };
  Stats.prototype.isDirectory = function () { return (this.mode & 0o170000) === 0o040000; };
  Stats.prototype.isSymbolicLink = function () { return false; };
  Stats.prototype.isBlockDevice = function () { return false; };
  Stats.prototype.isCharacterDevice = function () { return false; };
  Stats.prototype.isFIFO = function () { return false; };
  Stats.prototype.isSocket = function () { return false; };

  function Dirent(name, kind, parent) {
    this.name = name;
    this.parentPath = parent;
    this.path = parent;
    this._kind = kind;
  }
  Dirent.prototype.isFile = function () { return this._kind === 'File'; };
  Dirent.prototype.isDirectory = function () { return this._kind === 'Directory'; };
  Dirent.prototype.isSymbolicLink = function () { return false; };
  Dirent.prototype.isBlockDevice = function () { return false; };
  Dirent.prototype.isCharacterDevice = function () { return false; };
  Dirent.prototype.isFIFO = function () { return false; };
  Dirent.prototype.isSocket = function () { return false; };

  function statOf(at, syscall) { return host('stat', [at], syscall, at); }
  function exists(at) { return sandbox.call('stat', [at]).kind !== 'Error'; }
  function entriesOf(at) {
    var listed = host('list', [at], 'scandir', at).entries;
    return listed.slice().sort(function (a, b) { return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0; });
  }

  // --- the synchronous functions -------------------------------------------------------

  var fs = {};
  fs.readFileSync = function (file, options) {
    var at = toPath(file);
    var encoding = encodingOf(options);
    if (encoding !== null && Buffer.isEncoding(encoding) && /^utf-?8$/i.test(encoding)) return host('readText', [at], 'open', at).text;
    var bytes = Buffer._wrap(sandbox.fromBase64(host('readBytes', [at], 'open', at).base64));
    return encoding === null ? bytes : bytes.toString(encoding);
  };
  function write(file, data, options, fallbackFlag) {
    var at = toPath(file);
    var flag = flagOf(options, fallbackFlag);
    var encoding = encodingOf(options) || 'utf8';
    var answer;
    if (typeof data === 'string' && /^utf-?8$/i.test(encoding)) answer = sandbox.call('write', [at, data, 'utf8', flag]);
    else {
      var bytes = typeof data === 'string' ? Buffer.from(data, encoding) : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : null;
      if (bytes === null) throw sandbox.typeError('ERR_INVALID_ARG_TYPE', 'The "data" argument must be of type string or an instance of Buffer, TypedArray, or DataView. Received ' + sandbox.describeType(data));
      answer = sandbox.call('write', [at, sandbox.toBase64(bytes, false), 'base64', flag]);
    }
    changed();
    if (answer.kind === 'Error') throw sandbox.systemError(answer.code, 'open', at);
  }
  fs.writeFileSync = function (file, data, options) { write(file, data, options, 'w'); };
  fs.appendFileSync = function (file, data, options) { write(file, data, options, 'a'); };
  fs.existsSync = function (file) {
    try { return exists(toPath(file)); } catch (error) { return false; }
  };
  fs.statSync = function (file, options) {
    var at = toPath(file);
    var answer = sandbox.call('stat', [at]);
    if (answer.kind === 'Error') {
      if (options && options.throwIfNoEntry === false && answer.code === 'ENOENT') return undefined;
      throw sandbox.systemError(answer.code, 'stat', at);
    }
    return new Stats(answer);
  };
  fs.lstatSync = function (file, options) {
    var at = toPath(file);
    var answer = sandbox.call('stat', [at]);
    if (answer.kind === 'Error') {
      if (options && options.throwIfNoEntry === false && answer.code === 'ENOENT') return undefined;
      throw sandbox.systemError(answer.code, 'lstat', at);
    }
    return new Stats(answer);
  };
  fs.readdirSync = function (dir, options) {
    var at = toPath(dir);
    var withTypes = options !== null && typeof options === 'object' && options.withFileTypes === true;
    var recursive = options !== null && typeof options === 'object' && options.recursive === true;
    var out = [];
    (function walk(directory, prefix) {
      entriesOf(directory).forEach(function (entry) {
        var name = prefix === '' ? entry[0] : prefix + '/' + entry[0];
        out.push(withTypes ? new Dirent(entry[0], entry[1], directory) : name);
        if (recursive && entry[1] === 'Directory') walk(directory === '/' ? '/' + entry[0] : directory + '/' + entry[0], name);
      });
    })(at, '');
    return out;
  };
  fs.mkdirSync = function (dir, options) {
    var at = toPath(dir);
    var recursive = options !== null && typeof options === 'object' && options.recursive === true;
    if (!recursive) {
      host('mkdir', [at], 'mkdir', at);
      changed();
      return undefined;
    }
    var missing = [];
    var cursor = at;
    while (cursor !== '/') {
      var answer = sandbox.call('stat', [cursor]);
      if (answer.kind !== 'Error') {
        if (answer.kind !== 'Directory') throw sandbox.systemError(cursor === at ? 'EEXIST' : 'ENOTDIR', 'mkdir', at);
        break;
      }
      missing.unshift(cursor);
      cursor = path.dirname(cursor);
    }
    missing.forEach(function (each) { host('mkdir', [each], 'mkdir', at); });
    if (missing.length > 0) changed();
    return missing.length > 0 ? missing[0] : undefined;
  };
  function removeTree(at) {
    var info = sandbox.call('stat', [at]);
    if (info.kind === 'Directory') entriesOf(at).forEach(function (entry) { removeTree(at === '/' ? '/' + entry[0] : at + '/' + entry[0]); });
    host('remove', [at], 'rm', at);
  }
  fs.rmSync = function (target, options) {
    var at = toPath(target);
    var recursive = options !== null && typeof options === 'object' && options.recursive === true;
    var force = options !== null && typeof options === 'object' && options.force === true;
    var info = sandbox.call('stat', [at]);
    if (info.kind === 'Error') {
      if (force && info.code === 'ENOENT') return;
      throw sandbox.systemError(info.code, 'rm', at);
    }
    if (info.kind === 'Directory' && !recursive) {
      var error = new Error('Path is a directory: rm returned EISDIR (is a directory) ' + at);
      error.code = 'ERR_FS_EISDIR';
      throw error;
    }
    removeTree(at);
    changed();
  };
  fs.rmdirSync = function (dir, options) {
    var at = toPath(dir);
    var info = statOf(at, 'rmdir');
    if (info.kind !== 'Directory') throw sandbox.systemError('ENOTDIR', 'rmdir', at);
    if (options && options.recursive === true) removeTree(at);
    else host('remove', [at], 'rmdir', at);
    changed();
  };
  fs.unlinkSync = function (file) {
    var at = toPath(file);
    var info = statOf(at, 'unlink');
    if (info.kind === 'Directory') throw sandbox.systemError('EISDIR', 'unlink', at);
    host('remove', [at], 'unlink', at);
    changed();
  };
  fs.renameSync = function (from, to) {
    var a = toPath(from, 'oldPath');
    var b = toPath(to, 'newPath');
    host('rename', [a, b], 'rename', a, b);
    changed();
  };
  fs.copyFileSync = function (from, to, mode) {
    var a = toPath(from, 'src');
    var b = toPath(to, 'dest');
    var base64 = host('readBytes', [a], 'copyfile', a, b).base64;
    var answer = sandbox.call('write', [b, base64, 'base64', (mode & 1) === 1 ? 'wx' : 'w']);
    changed();
    if (answer.kind === 'Error') throw sandbox.systemError(answer.code, 'copyfile', a, b);
  };
  fs.cpSync = function (from, to, options) {
    var a = toPath(from, 'src');
    var b = toPath(to, 'dest');
    var info = statOf(a, 'cp');
    if (info.kind === 'Directory') {
      if (!(options && options.recursive === true)) {
        var error = new Error('Recursive option is required to copy a directory: ' + a);
        error.code = 'ERR_FS_EISDIR';
        throw error;
      }
      fs.mkdirSync(b, { recursive: true });
      entriesOf(a).forEach(function (entry) { fs.cpSync(a + '/' + entry[0], b + '/' + entry[0], options); });
      return;
    }
    if (options && options.errorOnExist === true && options.force === false && exists(b)) throw sandbox.systemError('EEXIST', 'cp', b);
    if (options && options.force === false && exists(b)) return;
    fs.copyFileSync(a, b);
  };
  fs.accessSync = function (file) {
    var at = toPath(file);
    statOf(at, 'access');
  };
  fs.realpathSync = function (file) {
    var at = toPath(file);
    statOf(at, 'realpath');
    return at;
  };
  fs.realpathSync.native = fs.realpathSync;
  fs.mkdtempSync = function (prefix) {
    var letters = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    for (var attempt = 0; attempt < 100; attempt++) {
      var suffix = '';
      for (var i = 0; i < 6; i++) suffix += letters.charAt(Math.floor(Math.random() * letters.length));
      var at = toPath(String(prefix) + suffix);
      if (exists(at)) continue;
      host('mkdir', [at], 'mkdtemp', at);
      changed();
      return at;
    }
    throw sandbox.systemError('EEXIST', 'mkdtemp', String(prefix) + 'XXXXXX');
  };
  fs.truncateSync = function (file, length) {
    var at = toPath(file);
    var bytes = Buffer._wrap(sandbox.fromBase64(host('readBytes', [at], 'open', at).base64));
    var size = length === undefined ? 0 : length;
    var out = Buffer.alloc(size);
    out.set(bytes.subarray(0, Math.min(size, bytes.length)));
    write(at, out, null, 'w');
  };
  fs.readlinkSync = function (file) {
    var at = toPath(file);
    statOf(at, 'readlink');
    throw sandbox.systemError('EINVAL', 'readlink', at);
  };

  var NO_FDS = 'the sandbox\'s node:fs reads and writes whole files by their paths, without file descriptors';
  var UNAVAILABLE = {
    open: NO_FDS, close: NO_FDS, read: NO_FDS, write: NO_FDS, fstat: NO_FDS, fsync: NO_FDS, fdatasync: NO_FDS, ftruncate: NO_FDS, futimes: NO_FDS, fchmod: NO_FDS, fchown: NO_FDS, readv: NO_FDS, writev: NO_FDS,
    symlink: 'the workspace has no links', link: 'the workspace has no links', lchown: 'the workspace has no owners', chown: 'the workspace has no owners', lchmod: 'the workspace has no links',
    chmod: 'the sandbox\'s node:fs does not change modes', utimes: 'the sandbox\'s node:fs does not change times', lutimes: 'the sandbox\'s node:fs does not change times',
    opendir: 'the sandbox\'s node:fs lists a directory whole, with readdir', statfs: 'the workspace is not a mounted file system',
  };
  Object.keys(UNAVAILABLE).forEach(function (name) {
    fs[name + 'Sync'] = sandbox.unavailable('fs.' + name + 'Sync', UNAVAILABLE[name]);
  });

  // --- callbacks and promises, over the synchronous functions ------------------------------

  var promises = {};
  Object.keys(fs).forEach(function (name) {
    if (!/Sync$/.test(name)) return;
    var base = name.slice(0, -4);
    var sync = fs[name];
    if (Object.prototype.hasOwnProperty.call(UNAVAILABLE, base)) {
      fs[base] = sandbox.unavailable('fs.' + base, UNAVAILABLE[base]);
      promises[base === 'open' ? 'open' : base] = sandbox.unavailable('fs.promises.' + base, UNAVAILABLE[base]);
      return;
    }
    if (base === 'exists') {
      fs.exists = function (file, callback) { var found = sync(file); Promise.resolve().then(function () { callback(found); }); };
      return;
    }
    fs[base] = function () {
      var args = Array.prototype.slice.call(arguments);
      var callback = args.pop();
      if (typeof callback !== 'function') throw sandbox.typeError('ERR_INVALID_ARG_TYPE', 'The "cb" argument must be of type function. Received ' + sandbox.describeType(callback));
      var outcome;
      try { outcome = { ok: true, value: sync.apply(null, args) }; } catch (error) { outcome = { ok: false, error: error }; }
      Promise.resolve().then(function () {
        try {
          if (outcome.ok) callback(null, outcome.value);
          else callback(outcome.error);
        } catch (thrown) {
          sandbox.uncaught(thrown);
        }
      });
    };
    if (base !== 'realpath') {
      promises[base === 'rm' ? 'rm' : base] = function () {
        var args = arguments;
        return new Promise(function (resolve) { resolve(sync.apply(null, args)); });
      };
    }
  });
  fs.realpath.native = fs.realpath;
  promises.realpath = function (file) { return new Promise(function (resolve) { resolve(fs.realpathSync(file)); }); };
  promises.access = function (file) { return new Promise(function (resolve) { fs.accessSync(file); resolve(undefined); }); };
  promises.open = sandbox.unavailable('fs.promises.open', NO_FDS);
  promises.opendir = sandbox.unavailable('fs.promises.opendir', UNAVAILABLE.opendir);
  promises.watch = sandbox.unavailable('fs.promises.watch', 'the sandbox has no file watchers');
  promises.glob = sandbox.unavailable('fs.promises.glob', 'the sandbox\'s node:fs has the functions of Node 22 without glob');

  var constants = { F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1, COPYFILE_EXCL: 1, COPYFILE_FICLONE: 2, COPYFILE_FICLONE_FORCE: 4, O_RDONLY: 0, O_WRONLY: 1, O_RDWR: 2, O_CREAT: 64, O_EXCL: 128, O_TRUNC: 512, O_APPEND: 1024, S_IFMT: 0o170000, S_IFREG: 0o100000, S_IFDIR: 0o040000, S_IFLNK: 0o120000 };
  promises.constants = constants;
  Object.keys(constants).forEach(function (key) { if (/^[FRWX]_OK$/.test(key)) fs[key] = constants[key]; });
  fs.constants = constants;
  fs.promises = promises;
  fs.Stats = Stats;
  fs.Dirent = Dirent;
  fs.watch = sandbox.unavailable('fs.watch', 'the sandbox has no file watchers');
  fs.watchFile = sandbox.unavailable('fs.watchFile', 'the sandbox has no file watchers');
  fs.unwatchFile = sandbox.unavailable('fs.unwatchFile', 'the sandbox has no file watchers');
  fs.createReadStream = sandbox.unavailable('fs.createReadStream', 'the sandbox has no streams; read the file whole with readFileSync');
  fs.createWriteStream = sandbox.unavailable('fs.createWriteStream', 'the sandbox has no streams; write the file whole with writeFileSync');
  fs.glob = sandbox.unavailable('fs.glob', 'the sandbox\'s node:fs has the functions of Node 22 without glob');
  fs.globSync = fs.glob;
  return fs;
}`;
