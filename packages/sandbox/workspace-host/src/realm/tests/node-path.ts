// node:path in the test runner (18.3 step 5): the POSIX functions, following
// Node's own algorithms, since the workspace's paths are POSIX paths. Relative
// paths resolve against `process.cwd()`. `path.win32` is there, and each of its
// functions says it is not available in the sandbox.

/** A built-in module of the runner: `function (require, sandbox)` returning its exports. */
export const NODE_PATH: string = String.raw`function (require, sandbox) {
  function check(value, name) {
    if (typeof value !== 'string') throw sandbox.typeError('ERR_INVALID_ARG_TYPE', 'The "' + name + '" argument must be of type string. Received ' + sandbox.describeType(value));
  }

  // Resolves . and .. in a path without its leading slash.
  function normalizeString(path, allowAboveRoot) {
    var res = '';
    var lastSegmentLength = 0;
    var lastSlash = -1;
    var dots = 0;
    var code = 0;
    for (var i = 0; i <= path.length; ++i) {
      if (i < path.length) code = path.charCodeAt(i);
      else if (code === 47) break;
      else code = 47;
      if (code === 47) {
        if (lastSlash === i - 1 || dots === 1) {
          // nothing: an empty segment or a single dot
        } else if (dots === 2) {
          if (res.length < 2 || lastSegmentLength !== 2 || res.charCodeAt(res.length - 1) !== 46 || res.charCodeAt(res.length - 2) !== 46) {
            if (res.length > 2) {
              var lastSlashIndex = res.lastIndexOf('/');
              if (lastSlashIndex === -1) { res = ''; lastSegmentLength = 0; }
              else { res = res.slice(0, lastSlashIndex); lastSegmentLength = res.length - 1 - res.lastIndexOf('/'); }
              lastSlash = i;
              dots = 0;
              continue;
            } else if (res.length !== 0) {
              res = '';
              lastSegmentLength = 0;
              lastSlash = i;
              dots = 0;
              continue;
            }
          }
          if (allowAboveRoot) { res += res.length > 0 ? '/..' : '..'; lastSegmentLength = 2; }
        } else {
          if (res.length > 0) res += '/' + path.slice(lastSlash + 1, i);
          else res = path.slice(lastSlash + 1, i);
          lastSegmentLength = i - lastSlash - 1;
        }
        lastSlash = i;
        dots = 0;
      } else if (code === 46 && dots !== -1) {
        ++dots;
      } else {
        dots = -1;
      }
    }
    return res;
  }

  var path = {
    sep: '/',
    delimiter: ':',
    resolve: function () {
      var resolvedPath = '';
      var resolvedAbsolute = false;
      for (var i = arguments.length - 1; i >= -1 && !resolvedAbsolute; i--) {
        var segment = i >= 0 ? arguments[i] : sandbox.cwd();
        check(segment, 'paths[' + i + ']');
        if (segment.length === 0) continue;
        resolvedPath = segment + '/' + resolvedPath;
        resolvedAbsolute = segment.charCodeAt(0) === 47;
      }
      resolvedPath = normalizeString(resolvedPath, !resolvedAbsolute);
      if (resolvedAbsolute) return '/' + resolvedPath;
      return resolvedPath.length > 0 ? resolvedPath : '.';
    },
    normalize: function (p) {
      check(p, 'path');
      if (p.length === 0) return '.';
      var isAbsolute = p.charCodeAt(0) === 47;
      var trailing = p.charCodeAt(p.length - 1) === 47;
      p = normalizeString(p, !isAbsolute);
      if (p.length === 0) {
        if (isAbsolute) return '/';
        return trailing ? './' : '.';
      }
      if (trailing) p += '/';
      return isAbsolute ? '/' + p : p;
    },
    isAbsolute: function (p) {
      check(p, 'path');
      return p.length > 0 && p.charCodeAt(0) === 47;
    },
    join: function () {
      var joined;
      for (var i = 0; i < arguments.length; ++i) {
        var arg = arguments[i];
        check(arg, 'path');
        if (arg.length > 0) joined = joined === undefined ? arg : joined + '/' + arg;
      }
      if (joined === undefined) return '.';
      return path.normalize(joined);
    },
    relative: function (from, to) {
      check(from, 'from');
      check(to, 'to');
      if (from === to) return '';
      from = path.resolve(from);
      to = path.resolve(to);
      if (from === to) return '';
      var fromStart = 1;
      var fromEnd = from.length;
      var fromLen = fromEnd - fromStart;
      var toStart = 1;
      var toLen = to.length - toStart;
      var length = fromLen < toLen ? fromLen : toLen;
      var lastCommonSep = -1;
      var i = 0;
      for (; i < length; i++) {
        var fromCode = from.charCodeAt(fromStart + i);
        if (fromCode !== to.charCodeAt(toStart + i)) break;
        else if (fromCode === 47) lastCommonSep = i;
      }
      if (i === length) {
        if (toLen > length) {
          if (to.charCodeAt(toStart + i) === 47) return to.slice(toStart + i + 1);
          if (i === 0) return to.slice(toStart + i);
        } else if (fromLen > length) {
          if (from.charCodeAt(fromStart + i) === 47) lastCommonSep = i;
          else if (i === 0) lastCommonSep = 0;
        }
      }
      var out = '';
      for (i = fromStart + lastCommonSep + 1; i <= fromEnd; ++i) {
        if (i === fromEnd || from.charCodeAt(i) === 47) out += out.length === 0 ? '..' : '/..';
      }
      return out + to.slice(toStart + lastCommonSep);
    },
    toNamespacedPath: function (p) { return p; },
    dirname: function (p) {
      check(p, 'path');
      if (p.length === 0) return '.';
      var hasRoot = p.charCodeAt(0) === 47;
      var end = -1;
      var matchedSlash = true;
      for (var i = p.length - 1; i >= 1; --i) {
        if (p.charCodeAt(i) === 47) {
          if (!matchedSlash) { end = i; break; }
        } else {
          matchedSlash = false;
        }
      }
      if (end === -1) return hasRoot ? '/' : '.';
      if (hasRoot && end === 1) return '//';
      return p.slice(0, end);
    },
    basename: function (p, suffix) {
      if (suffix !== undefined) check(suffix, 'suffix');
      check(p, 'path');
      var start = 0;
      var end = -1;
      var matchedSlash = true;
      var i;
      if (suffix !== undefined && suffix.length > 0 && suffix.length <= p.length) {
        if (suffix === p) return '';
        var extIdx = suffix.length - 1;
        var firstNonSlashEnd = -1;
        for (i = p.length - 1; i >= 0; --i) {
          var code = p.charCodeAt(i);
          if (code === 47) {
            if (!matchedSlash) { start = i + 1; break; }
          } else {
            if (firstNonSlashEnd === -1) { matchedSlash = false; firstNonSlashEnd = i + 1; }
            if (extIdx >= 0) {
              if (code === suffix.charCodeAt(extIdx)) {
                if (--extIdx === -1) end = i;
              } else {
                extIdx = -1;
                end = firstNonSlashEnd;
              }
            }
          }
        }
        if (start === end) end = firstNonSlashEnd;
        else if (end === -1) end = p.length;
        return p.slice(start, end);
      }
      for (i = p.length - 1; i >= 0; --i) {
        if (p.charCodeAt(i) === 47) {
          if (!matchedSlash) { start = i + 1; break; }
        } else if (end === -1) {
          matchedSlash = false;
          end = i + 1;
        }
      }
      if (end === -1) return '';
      return p.slice(start, end);
    },
    extname: function (p) {
      check(p, 'path');
      var startDot = -1;
      var startPart = 0;
      var end = -1;
      var matchedSlash = true;
      var preDotState = 0;
      for (var i = p.length - 1; i >= 0; --i) {
        var code = p.charCodeAt(i);
        if (code === 47) {
          if (!matchedSlash) { startPart = i + 1; break; }
          continue;
        }
        if (end === -1) { matchedSlash = false; end = i + 1; }
        if (code === 46) {
          if (startDot === -1) startDot = i;
          else if (preDotState !== 1) preDotState = 1;
        } else if (startDot !== -1) {
          preDotState = -1;
        }
      }
      if (startDot === -1 || end === -1 || preDotState === 0 || (preDotState === 1 && startDot === end - 1 && startDot === startPart + 1)) return '';
      return p.slice(startDot, end);
    },
    parse: function (p) {
      check(p, 'path');
      var ret = { root: '', dir: '', base: '', ext: '', name: '' };
      if (p.length === 0) return ret;
      var isAbsolute = p.charCodeAt(0) === 47;
      var start = 0;
      if (isAbsolute) { ret.root = '/'; start = 1; }
      var startDot = -1;
      var startPart = 0;
      var end = -1;
      var matchedSlash = true;
      var preDotState = 0;
      for (var i = p.length - 1; i >= start; --i) {
        var code = p.charCodeAt(i);
        if (code === 47) {
          if (!matchedSlash) { startPart = i + 1; break; }
          continue;
        }
        if (end === -1) { matchedSlash = false; end = i + 1; }
        if (code === 46) {
          if (startDot === -1) startDot = i;
          else if (preDotState !== 1) preDotState = 1;
        } else if (startDot !== -1) {
          preDotState = -1;
        }
      }
      if (end !== -1) {
        var from = startPart === 0 && isAbsolute ? 1 : startPart;
        if (startDot === -1 || preDotState === 0 || (preDotState === 1 && startDot === end - 1 && startDot === startPart + 1)) {
          ret.base = ret.name = p.slice(from, end);
        } else {
          ret.name = p.slice(from, startDot);
          ret.base = p.slice(from, end);
          ret.ext = p.slice(startDot, end);
        }
      }
      if (startPart > 0) ret.dir = p.slice(0, startPart - 1);
      else if (isAbsolute) ret.dir = '/';
      return ret;
    },
    format: function (parts) {
      if (parts === null || typeof parts !== 'object') throw sandbox.typeError('ERR_INVALID_ARG_TYPE', 'The "pathObject" argument must be of type object. Received ' + sandbox.describeType(parts));
      var dir = parts.dir || parts.root;
      var base = parts.base || ((parts.name || '') + (parts.ext ? (parts.ext.charAt(0) === '.' ? '' : '.') + parts.ext : ''));
      if (!dir) return base;
      return dir === parts.root ? dir + base : dir + '/' + base;
    },
    matchesGlob: sandbox.unavailable('path.matchesGlob', 'glob matching is not part of the sandbox\'s node:path'),
  };
  path.posix = path;
  var win32 = { sep: '\\', delimiter: ';' };
  Object.keys(path).forEach(function (key) {
    if (typeof path[key] === 'function') win32[key] = sandbox.unavailable('path.win32.' + key, 'the sandbox has POSIX paths only');
  });
  win32.posix = path;
  win32.win32 = win32;
  path.win32 = win32;
  return path;
}`;
