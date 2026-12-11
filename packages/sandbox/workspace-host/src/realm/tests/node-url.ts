// node:url in the test runner (18.3 step 5): URL and URLSearchParams as the
// WHATWG standard parses and serializes them (without international domain
// names, which are only lowercased), fileURLToPath, pathToFileURL, and the
// legacy parse, format and resolve. node:querystring is here too.

/** A built-in module of the runner: `function (require, sandbox)` returning its exports. */
export const NODE_URL: string = String.raw`function (require, sandbox) {
  var SPECIAL = { 'http:': '80', 'https:': '443', 'ws:': '80', 'wss:': '443', 'ftp:': '21', 'file:': '' };

  function percent(text, keep) {
    var bytes = sandbox.utf8(text);
    var out = '';
    for (var i = 0; i < bytes.length; i++) {
      var b = bytes[i];
      var c = String.fromCharCode(b);
      if (b < 0x80 && b > 0x20 && b !== 0x7f && keep(c)) out += c;
      else out += '%' + (b < 16 ? '0' : '') + b.toString(16).toUpperCase();
    }
    return out;
  }
  var inPath = function (c) { return '"<>\u0060#?{}^'.indexOf(c) < 0; };
  var inOpaque = function () { return true; };
  var inQuery = function (special) { return function (c) { return '"#<>'.indexOf(c) < 0 && !(special && c === "'"); }; };
  var inFragment = function (c) { return '"<>\u0060'.indexOf(c) < 0; };
  var inUser = function (c) { return '"#<>?\u0060{}/:;=@[\\]^|'.indexOf(c) < 0; };

  function invalid(input) {
    var error = new TypeError('Invalid URL');
    error.code = 'ERR_INVALID_URL';
    error.input = input;
    return error;
  }

  function parseHost(text, special, input) {
    if (text.charAt(0) === '[') {
      if (text.charAt(text.length - 1) !== ']') throw invalid(input);
      return '[' + ipv6String(ipv6(text.slice(1, -1), input)) + ']';
    }
    var host = special ? decodeURIComponentSafe(text).toLowerCase() : percent(text, function (c) { return c !== ' '; });
    if (special && /[\u0000\t\n\r #/:<>?@[\\\]^|%]/.test(host)) throw invalid(input);
    if (special && host === '' ) throw invalid(input);
    return host;
  }
  // The URL standard's IPv6 parser: eight 16-bit pieces, one "::" at most, an IPv4 tail.
  function ipv6(text, input) {
    var address = [0, 0, 0, 0, 0, 0, 0, 0];
    var piece = 0;
    var compress = null;
    var i = 0;
    var at = function () { return text.charAt(i); };
    var digit = /[0-9]/;
    if (at() === ':') {
      if (text.charAt(1) !== ':') throw invalid(input);
      i += 2;
      piece += 1;
      compress = piece;
    }
    while (i < text.length) {
      if (piece === 8) throw invalid(input);
      if (at() === ':') {
        if (compress !== null) throw invalid(input);
        i++;
        piece++;
        compress = piece;
        continue;
      }
      var value = 0;
      var length = 0;
      while (length < 4 && /[0-9a-fA-F]/.test(at())) { value = value * 16 + parseInt(at(), 16); i++; length++; }
      if (at() === '.') {
        if (length === 0 || piece > 6) throw invalid(input);
        i -= length;
        var seen = 0;
        while (i < text.length) {
          var part = null;
          if (seen > 0) {
            if (at() !== '.' || seen >= 4) throw invalid(input);
            i++;
          }
          if (!digit.test(at())) throw invalid(input);
          while (digit.test(at())) {
            var n = parseInt(at(), 10);
            if (part === null) part = n;
            else if (part === 0) throw invalid(input);
            else part = part * 10 + n;
            if (part > 255) throw invalid(input);
            i++;
          }
          address[piece] = address[piece] * 256 + part;
          seen++;
          if (seen === 2 || seen === 4) piece++;
        }
        if (seen !== 4) throw invalid(input);
        break;
      } else if (at() === ':') {
        i++;
        if (i >= text.length) throw invalid(input);
      } else if (i < text.length) throw invalid(input);
      address[piece] = value;
      piece++;
    }
    if (compress !== null) {
      var swaps = piece - compress;
      piece = 7;
      while (piece !== 0 && swaps > 0) {
        var held = address[piece];
        address[piece] = address[compress + swaps - 1];
        address[compress + swaps - 1] = held;
        piece--;
        swaps--;
      }
    } else if (piece !== 8) throw invalid(input);
    return address;
  }
  function ipv6String(address) {
    var best = -1;
    var bestLength = 1;
    for (var start = 0; start < 8;) {
      if (address[start] !== 0) { start++; continue; }
      var end = start;
      while (end < 8 && address[end] === 0) end++;
      if (end - start > bestLength) { best = start; bestLength = end - start; }
      start = end;
    }
    var out = '';
    var skipping = false;
    for (var p = 0; p < 8; p++) {
      if (skipping && address[p] === 0) continue;
      skipping = false;
      if (best === p) { out += p === 0 ? '::' : ':'; skipping = true; continue; }
      out += address[p].toString(16);
      if (p !== 7) out += ':';
    }
    return out;
  }
  function decodeURIComponentSafe(text) {
    try { return decodeURIComponent(text); } catch (error) { return text; }
  }

  // The parts of a URL: { protocol, username, password, hostname, port, path (array or opaque string), query, fragment, hasAuthority }.
  function parse(raw, base) {
    var input = String(raw).replace(/^[\u0000- ]+|[\u0000- ]+$/g, '').replace(/[\t\n\r]/g, '');
    var scheme = /^([a-zA-Z][a-zA-Z0-9+.\-]*):/.exec(input);
    var url;
    if (scheme !== null) {
      var protocol = scheme[1].toLowerCase() + ':';
      var rest = input.slice(scheme[0].length);
      var special = Object.prototype.hasOwnProperty.call(SPECIAL, protocol);
      if (special) rest = rest.replace(/\\/g, '/');
      if (special && protocol !== 'file:' && base !== undefined && base.protocol === protocol && rest.charAt(0) !== '/') {
        return relative(rest, base, input);
      }
      url = { protocol: protocol, username: '', password: '', hostname: null, port: '', path: [], query: null, fragment: null };
      if (special && protocol !== 'file:') {
        rest = rest.replace(/^\/*/, '');
        return authority(url, rest, input);
      }
      if (protocol === 'file:') {
        if (rest.slice(0, 2) === '//') return authority(url, rest.slice(2), input);
        url.hostname = '';
        return pathAndAfter(url, rest, input);
      }
      if (rest.slice(0, 2) === '//') return authority(url, rest.slice(2), input);
      if (rest.charAt(0) === '/') return pathAndAfter(url, rest, input);
      // An opaque path: mailto:, data:, javascript: and the like.
      var cut = rest.search(/[?#]/);
      url.path = cut < 0 ? rest : rest.slice(0, cut);
      url.path = percent(url.path, inOpaque).replace(/%25/g, '%');
      return queryAndFragment(url, cut < 0 ? '' : rest.slice(cut), input);
    }
    if (base === undefined) throw invalid(raw);
    return relative(input, base, raw);
  }

  function relative(input, base, raw) {
    var special = Object.prototype.hasOwnProperty.call(SPECIAL, base.protocol);
    if (special) input = input.replace(/\\/g, '/');
    var url = { protocol: base.protocol, username: base.username, password: base.password, hostname: base.hostname, port: base.port, path: Array.isArray(base.path) ? base.path.slice() : base.path, query: base.query, fragment: null };
    if (typeof base.path === 'string') {
      if (input.charAt(0) !== '#') throw invalid(raw);
      return queryAndFragment(url, input, raw);
    }
    if (input.slice(0, 2) === '//') {
      url.username = ''; url.password = ''; url.port = ''; url.path = []; url.query = null;
      return authority(url, input.slice(2), raw);
    }
    if (input === '') return url;
    if (input.charAt(0) === '?' || input.charAt(0) === '#') {
      if (input.charAt(0) === '?') url.query = null;
      return queryAndFragment(url, input, raw);
    }
    url.query = null;
    if (input.charAt(0) === '/') { url.path = []; return pathAndAfter(url, input, raw); }
    url.path.pop();
    return pathAndAfter(url, input, raw, true);
  }

  function authority(url, rest, input) {
    var special = Object.prototype.hasOwnProperty.call(SPECIAL, url.protocol);
    var end = rest.search(special ? /[\/?#\\]/ : /[\/?#]/);
    var auth = end < 0 ? rest : rest.slice(0, end);
    var after = end < 0 ? '' : rest.slice(end);
    var at = auth.lastIndexOf('@');
    if (at >= 0) {
      var credentials = auth.slice(0, at);
      auth = auth.slice(at + 1);
      var colon = credentials.indexOf(':');
      url.username = percent(colon < 0 ? credentials : credentials.slice(0, colon), inUser).replace(/%25/g, '%');
      url.password = colon < 0 ? '' : percent(credentials.slice(colon + 1), inUser).replace(/%25/g, '%');
    }
    var portAt = auth.charAt(0) === '[' ? auth.indexOf(']:') + 1 : auth.lastIndexOf(':');
    var host = portAt > 0 ? auth.slice(0, portAt) : auth;
    var port = portAt > 0 ? auth.slice(portAt + 1) : '';
    if (port !== '' && !/^[0-9]+$/.test(port)) throw invalid(input);
    if (port !== '') {
      var number = parseInt(port, 10);
      if (number > 65535) throw invalid(input);
      port = String(number);
      if (SPECIAL[url.protocol] === port) port = '';
    }
    if (url.protocol === 'file:') {
      url.hostname = host === '' || host.toLowerCase() === 'localhost' ? '' : parseHost(host, true, input);
    } else if (special) {
      url.hostname = parseHost(host, true, input);
    } else {
      url.hostname = host === '' ? '' : parseHost(host, false, input);
    }
    url.port = port;
    url.path = [];
    return pathAndAfter(url, after, input);
  }

  function pathAndAfter(url, rest, input, merging) {
    var cut = rest.search(/[?#]/);
    var path = cut < 0 ? rest : rest.slice(0, cut);
    var segments = path.split('/');
    if (!merging && segments[0] === '') segments.shift();
    else if (merging && segments[0] === '' && segments.length > 1) segments.shift();
    var out = url.path;
    for (var i = 0; i < segments.length; i++) {
      var segment = segments[i];
      var lower = segment.toLowerCase();
      var last = i === segments.length - 1;
      if (lower === '..' || lower === '.%2e' || lower === '%2e.' || lower === '%2e%2e') {
        if (out.length > 0 && !(url.protocol === 'file:' && out.length === 1 && /^[A-Za-z]:$/.test(out[0]))) out.pop();
        if (last) out.push('');
      } else if (lower === '.' || lower === '%2e') {
        if (last) out.push('');
      } else {
        out.push(percent(segment, inPath).replace(/%25/g, '%'));
      }
    }
    if (path === '' && Object.prototype.hasOwnProperty.call(SPECIAL, url.protocol) && out.length === 0) out.push('');
    url.path = out;
    return queryAndFragment(url, cut < 0 ? '' : rest.slice(cut), input);
  }

  function queryAndFragment(url, rest, input) {
    var special = Object.prototype.hasOwnProperty.call(SPECIAL, url.protocol);
    var hash = rest.indexOf('#');
    var query = hash < 0 ? rest : rest.slice(0, hash);
    if (query.charAt(0) === '?') url.query = percent(query.slice(1), inQuery(special)).replace(/%25/g, '%');
    if (hash >= 0) url.fragment = percent(rest.slice(hash + 1), inFragment).replace(/%25/g, '%');
    return url;
  }

  function pathname(url) {
    if (typeof url.path === 'string') return url.path;
    if (url.hostname === null && url.path.length > 1 && url.path[0] === '') return '/.' + '/' + url.path.join('/');
    return url.path.length === 0 ? '' : '/' + url.path.join('/');
  }
  function host(url) {
    if (url.hostname === null) return '';
    return url.hostname + (url.port === '' ? '' : ':' + url.port);
  }
  function serialize(url, excludeFragment) {
    var out = url.protocol;
    if (url.hostname !== null) {
      out += '//';
      if (url.username !== '' || url.password !== '') out += url.username + (url.password !== '' ? ':' + url.password : '') + '@';
      out += host(url);
    }
    out += pathname(url);
    if (url.query !== null) out += '?' + url.query;
    if (!excludeFragment && url.fragment !== null) out += '#' + url.fragment;
    return out;
  }

  // --- URLSearchParams -------------------------------------------------------------------

  function formDecode(text) {
    var replaced = text.replace(/\+/g, ' ');
    var bytes = [];
    for (var i = 0; i < replaced.length; i++) {
      var c = replaced.charAt(i);
      if (c === '%' && /^[0-9a-fA-F]{2}$/.test(replaced.substr(i + 1, 2))) { bytes.push(parseInt(replaced.substr(i + 1, 2), 16)); i += 2; continue; }
      var encoded = sandbox.utf8(c);
      if (c.charCodeAt(0) >= 0xd800 && c.charCodeAt(0) <= 0xdbff && i + 1 < replaced.length) { encoded = sandbox.utf8(c + replaced.charAt(i + 1)); i++; }
      for (var j = 0; j < encoded.length; j++) bytes.push(encoded[j]);
    }
    return sandbox.fromUtf8(new Uint8Array(bytes));
  }
  function formEncode(text) {
    return percent(String(text), function (c) { return /[A-Za-z0-9*\-._ ]/.test(c); }).replace(/ /g, '+');
  }
  function parsePairs(text) {
    var out = [];
    if (text === '') return out;
    text.split('&').forEach(function (piece) {
      if (piece === '') return;
      var eq = piece.indexOf('=');
      out.push(eq < 0 ? [formDecode(piece), ''] : [formDecode(piece.slice(0, eq)), formDecode(piece.slice(eq + 1))]);
    });
    return out;
  }

  function URLSearchParams(init) {
    this._list = [];
    this._url = null;
    if (init === undefined || init === null) return;
    if (typeof init === 'object' || typeof init === 'function') {
      if (typeof init[Symbol.iterator] === 'function') {
        var self = this;
        Array.from(init).forEach(function (pair) {
          var items = Array.from(pair);
          if (items.length !== 2) throw sandbox.typeError('ERR_INVALID_TUPLE', 'Each query pair must be an iterable [name, value] tuple');
          self._list.push([String(items[0]), String(items[1])]);
        });
        return;
      }
      var list = this._list;
      Object.keys(init).forEach(function (key) { list.push([key, String(init[key])]); });
      return;
    }
    var text = String(init);
    this._list = parsePairs(text.charAt(0) === '?' ? text.slice(1) : text);
  }
  var params = URLSearchParams.prototype;
  params._update = function () {
    if (this._url === null) return;
    var text = this.toString();
    this._url._parts.query = text === '' ? null : text;
  };
  params.append = function (name, value) { this._list.push([String(name), String(value)]); this._update(); };
  params.delete = function (name, value) {
    var key = String(name);
    this._list = this._list.filter(function (pair) { return !(pair[0] === key && (value === undefined || pair[1] === String(value))); });
    this._update();
  };
  params.get = function (name) { var key = String(name); for (var i = 0; i < this._list.length; i++) if (this._list[i][0] === key) return this._list[i][1]; return null; };
  params.getAll = function (name) { var key = String(name); return this._list.filter(function (pair) { return pair[0] === key; }).map(function (pair) { return pair[1]; }); };
  params.has = function (name, value) { var key = String(name); return this._list.some(function (pair) { return pair[0] === key && (value === undefined || pair[1] === String(value)); }); };
  params.set = function (name, value) {
    var key = String(name);
    var found = false;
    this._list = this._list.filter(function (pair) {
      if (pair[0] !== key) return true;
      if (found) return false;
      found = true;
      pair[1] = String(value);
      return true;
    });
    if (!found) this._list.push([key, String(value)]);
    this._update();
  };
  params.sort = function () {
    var indexed = this._list.map(function (pair, index) { return [pair, index]; });
    indexed.sort(function (a, b) { return a[0][0] < b[0][0] ? -1 : a[0][0] > b[0][0] ? 1 : a[1] - b[1]; });
    this._list = indexed.map(function (entry) { return entry[0]; });
    this._update();
  };
  params.forEach = function (callback, thisArg) { var self = this; this._list.slice().forEach(function (pair) { callback.call(thisArg, pair[1], pair[0], self); }); };
  params.keys = function () { return this._list.map(function (pair) { return pair[0]; })[Symbol.iterator](); };
  params.values = function () { return this._list.map(function (pair) { return pair[1]; })[Symbol.iterator](); };
  params.entries = function () { return this._list.map(function (pair) { return [pair[0], pair[1]]; })[Symbol.iterator](); };
  params[Symbol.iterator] = params.entries;
  params.toString = function () { return this._list.map(function (pair) { return formEncode(pair[0]) + '=' + formEncode(pair[1]); }).join('&'); };
  Object.defineProperty(params, 'size', { get: function () { return this._list.length; } });
  params[Symbol.for('nodejs.util.inspect.custom')] = function () {
    return 'URLSearchParams {' + (this._list.length === 0 ? '}' : ' ' + this._list.map(function (pair) { return "'" + pair[0] + "' => '" + pair[1] + "'"; }).join(', ') + ' }');
  };

  // --- URL ---------------------------------------------------------------------------------

  function URL(input, base) {
    if (!(this instanceof URL)) throw new TypeError("Class constructor URL cannot be invoked without 'new'");
    if (arguments.length === 0) throw sandbox.typeError('ERR_MISSING_ARGS', 'The "url" argument must be specified');
    var baseParts = base === undefined ? undefined : base instanceof URL ? base._parts : parse(String(base), undefined);
    Object.defineProperty(this, '_parts', { value: parse(String(input), baseParts), writable: true, enumerable: false });
    var search = new URLSearchParams(this._parts.query === null ? '' : this._parts.query);
    search._url = this;
    Object.defineProperty(this, '_search', { value: search, writable: true, enumerable: false });
  }
  URL.canParse = function (input, base) { try { new URL(input, base); return true; } catch (error) { return false; } };
  URL.parse = function (input, base) { try { return new URL(input, base); } catch (error) { return null; } };
  URL.createObjectURL = sandbox.unavailable('URL.createObjectURL', 'the sandbox has no blobs');
  URL.revokeObjectURL = sandbox.unavailable('URL.revokeObjectURL', 'the sandbox has no blobs');
  function reparse(url, href) {
    url._parts = parse(href, undefined);
    url._search._list = parsePairs(url._parts.query === null ? '' : url._parts.query);
  }
  function accessor(name, get, set) {
    Object.defineProperty(URL.prototype, name, { get: get, set: set, enumerable: true, configurable: true });
  }
  accessor('href', function () { return serialize(this._parts, false); }, function (value) { reparse(this, String(value)); });
  accessor('origin', function () {
    var p = this._parts;
    if (p.protocol === 'blob:') { try { return new URL(pathname(p)).origin; } catch (error) { return 'null'; } }
    return Object.prototype.hasOwnProperty.call(SPECIAL, p.protocol) && p.protocol !== 'file:' ? p.protocol + '//' + host(p) : 'null';
  });
  accessor('protocol', function () { return this._parts.protocol; }, function (value) {
    var scheme = String(value).replace(/:.*$/, '').toLowerCase();
    if (!/^[a-z][a-z0-9+.\-]*$/.test(scheme)) return;
    if (Object.prototype.hasOwnProperty.call(SPECIAL, scheme + ':') !== Object.prototype.hasOwnProperty.call(SPECIAL, this._parts.protocol)) return;
    this._parts.protocol = scheme + ':';
    if (SPECIAL[this._parts.protocol] === this._parts.port) this._parts.port = '';
  });
  accessor('username', function () { return this._parts.username; }, function (value) { if (this._parts.hostname) this._parts.username = percent(String(value), inUser); });
  accessor('password', function () { return this._parts.password; }, function (value) { if (this._parts.hostname) this._parts.password = percent(String(value), inUser); });
  accessor('host', function () { return host(this._parts); }, function (value) {
    if (typeof this._parts.path === 'string') return;
    try { var parsed = parse(this._parts.protocol + '//' + String(value) + '/', undefined); this._parts.hostname = parsed.hostname; if (/:/.test(String(value).replace(/\[.*\]/, ''))) this._parts.port = parsed.port; } catch (error) { return; }
  });
  accessor('hostname', function () { return this._parts.hostname === null ? '' : this._parts.hostname; }, function (value) {
    if (typeof this._parts.path === 'string') return;
    try { this._parts.hostname = parse(this._parts.protocol + '//' + String(value).replace(/:.*$/, '') + '/', undefined).hostname; } catch (error) { return; }
  });
  accessor('port', function () { return this._parts.port; }, function (value) {
    var text = String(value);
    if (text === '') { this._parts.port = ''; return; }
    var digits = /^[0-9]+/.exec(text);
    if (digits === null || parseInt(digits[0], 10) > 65535) return;
    var port = String(parseInt(digits[0], 10));
    this._parts.port = SPECIAL[this._parts.protocol] === port ? '' : port;
  });
  accessor('pathname', function () { return pathname(this._parts); }, function (value) {
    if (typeof this._parts.path === 'string') return;
    var text = String(value);
    this._parts.path = [];
    pathAndAfter(this._parts, text.charAt(0) === '/' ? text.replace(/[?#]/g, function (c) { return encodeURIComponent(c); }) : '/' + text.replace(/[?#]/g, function (c) { return encodeURIComponent(c); }), text);
  });
  accessor('search', function () { return this._parts.query === null || this._parts.query === '' ? '' : '?' + this._parts.query; }, function (value) {
    var text = String(value);
    if (text === '') { this._parts.query = null; this._search._list = []; return; }
    if (text.charAt(0) === '?') text = text.slice(1);
    this._parts.query = percent(text, inQuery(Object.prototype.hasOwnProperty.call(SPECIAL, this._parts.protocol))).replace(/%25/g, '%');
    this._search._list = parsePairs(this._parts.query);
  });
  accessor('searchParams', function () { return this._search; });
  accessor('hash', function () { return this._parts.fragment === null || this._parts.fragment === '' ? '' : '#' + this._parts.fragment; }, function (value) {
    var text = String(value);
    if (text === '') { this._parts.fragment = null; return; }
    if (text.charAt(0) === '#') text = text.slice(1);
    this._parts.fragment = percent(text, inFragment).replace(/%25/g, '%');
  });
  URL.prototype.toString = function () { return this.href; };
  URL.prototype.toJSON = function () { return this.href; };
  URL.prototype[Symbol.for('nodejs.util.inspect.custom')] = function () {
    var self = this;
    var fields = ['href', 'origin', 'protocol', 'username', 'password', 'host', 'hostname', 'port', 'pathname', 'search', 'searchParams', 'hash'];
    return 'URL {\n' + fields.map(function (field) { return '  ' + field + ': ' + (field === 'searchParams' ? self.searchParams[Symbol.for('nodejs.util.inspect.custom')]() : "'" + self[field] + "'"); }).join(',\n') + '\n}';
  };

  // --- Node's functions --------------------------------------------------------------------

  function fileURLToPath(value) {
    var url = typeof value === 'string' ? new URL(value) : value;
    if (!(url instanceof URL) && !(url && typeof url.href === 'string')) throw sandbox.typeError('ERR_INVALID_ARG_TYPE', 'The "path" argument must be of type string or an instance of URL. Received ' + sandbox.describeType(value));
    if (url.protocol !== 'file:') throw sandbox.typeError('ERR_INVALID_URL_SCHEME', 'The URL must be of scheme file');
    if (url.hostname !== '') throw sandbox.typeError('ERR_INVALID_FILE_URL_HOST', 'File URL host must be "localhost" or empty on linux');
    if (/%2f/i.test(url.pathname)) throw sandbox.typeError('ERR_INVALID_FILE_URL_PATH', 'File URL path must not include encoded / characters');
    return decodeURIComponentSafe(url.pathname);
  }
  function pathToFileURL(file) {
    var resolved = require('path').resolve(String(file));
    if (String(file).charAt(String(file).length - 1) === '/' && resolved !== '/') resolved += '/';
    var encoded = resolved.replace(/%/g, '%25').replace(/\\/g, '%5C').replace(/\n/g, '%0A').replace(/\r/g, '%0D').replace(/\t/g, '%09').replace(/\?/g, '%3F').replace(/#/g, '%23');
    return new URL('file://' + encoded);
  }

  function Url() {
    this.protocol = null; this.slashes = null; this.auth = null; this.host = null; this.port = null; this.hostname = null;
    this.hash = null; this.search = null; this.query = null; this.pathname = null; this.path = null; this.href = null;
  }
  function legacyParse(text, parseQueryString, slashesDenoteHost) {
    var out = new Url();
    var rest = String(text).trim();
    var hashAt = rest.indexOf('#');
    if (hashAt >= 0) { out.hash = rest.slice(hashAt); rest = rest.slice(0, hashAt); }
    var queryAt = rest.indexOf('?');
    if (queryAt >= 0) { out.search = rest.slice(queryAt); out.query = rest.slice(queryAt + 1); rest = rest.slice(0, queryAt); }
    else if (parseQueryString) { out.search = ''; out.query = {}; }
    var scheme = /^([a-zA-Z][a-zA-Z0-9+.\-]*:)/.exec(rest);
    if (scheme !== null) { out.protocol = scheme[1].toLowerCase(); rest = rest.slice(scheme[1].length); }
    if (rest.slice(0, 2) === '//' && (out.protocol !== null || slashesDenoteHost)) {
      out.slashes = true;
      rest = rest.slice(2);
      var end = rest.search(/[\/]/);
      var authority = end < 0 ? rest : rest.slice(0, end);
      rest = end < 0 ? '' : rest.slice(end);
      var at = authority.lastIndexOf('@');
      if (at >= 0) { out.auth = decodeURIComponentSafe(authority.slice(0, at)); authority = authority.slice(at + 1); }
      out.host = authority.toLowerCase();
      var colon = out.host.lastIndexOf(':');
      if (colon >= 0 && /^[0-9]*$/.test(out.host.slice(colon + 1))) { out.port = out.host.slice(colon + 1) || null; out.hostname = out.host.slice(0, colon); }
      else out.hostname = out.host;
      if (rest === '' && out.protocol !== null && Object.prototype.hasOwnProperty.call(SPECIAL, out.protocol)) rest = '/';
    }
    out.pathname = rest === '' ? null : rest;
    if (parseQueryString && typeof out.query === 'string') out.query = require('querystring').parse(out.query);
    out.path = (out.pathname || '') + (out.search || '') || null;
    out.href = legacyFormat(out);
    return out;
  }
  function legacyFormat(object) {
    if (typeof object === 'string') return legacyFormat(legacyParse(object));
    if (object instanceof URL) return object.href;
    var protocol = object.protocol || '';
    if (protocol && protocol.charAt(protocol.length - 1) !== ':') protocol += ':';
    var auth = object.auth ? encodeURIComponent(object.auth).replace(/%3A/i, ':') + '@' : '';
    var hostText = object.host ? object.host : object.hostname ? object.hostname + (object.port ? ':' + object.port : '') : '';
    var pathText = object.pathname || '';
    var search = object.search || (object.query && typeof object.query === 'object' && Object.keys(object.query).length ? '?' + require('querystring').stringify(object.query) : '');
    if (search && search.charAt(0) !== '?') search = '?' + search;
    var hash = object.hash || '';
    if (hash && hash.charAt(0) !== '#') hash = '#' + hash;
    var slashes = object.slashes || Object.prototype.hasOwnProperty.call(SPECIAL, protocol) ? '//' : '';
    if (hostText === '' && !object.slashes && protocol !== 'file:') slashes = '';
    if (pathText && pathText.charAt(0) !== '/' && hostText) pathText = '/' + pathText;
    return protocol + slashes + auth + hostText + pathText.replace(/[?#]/g, encodeURIComponent) + search.replace('#', '%23') + hash;
  }

  return {
    URL: URL,
    URLSearchParams: URLSearchParams,
    fileURLToPath: fileURLToPath,
    pathToFileURL: pathToFileURL,
    parse: legacyParse,
    format: function (object, options) {
      if (object instanceof URL) {
        var copy = new URL(object.href);
        if (options && options.fragment === false) copy.hash = '';
        if (options && options.search === false) copy.search = '';
        if (options && options.auth === false) { copy.username = ''; copy.password = ''; }
        return copy.href;
      }
      return legacyFormat(object);
    },
    resolve: function (from, to) {
      var resolved = new URL(to, new URL(from, 'resolve://'));
      if (resolved.protocol === 'resolve:') return resolved.pathname + resolved.search + resolved.hash;
      return resolved.href;
    },
    domainToASCII: function (domain) { return String(domain).toLowerCase(); },
    domainToUnicode: function (domain) { return String(domain); },
    urlToHttpOptions: function (url) { return { protocol: url.protocol, hostname: url.hostname, hash: url.hash, search: url.search, pathname: url.pathname, path: url.pathname + url.search, href: url.href, port: url.port === '' ? undefined : Number(url.port) }; },
    Url: Url,
  };
}`;

/** node:querystring: Node's form encoding of objects. */
export const NODE_QUERYSTRING: string = String.raw`function (require, sandbox) {
  function unescape(text) {
    try { return decodeURIComponent(text.replace(/\+/g, ' ')); } catch (error) { return text; }
  }
  function escape(text) {
    return encodeURIComponent(text).replace(/[!'()*]/g, function (c) { return '%' + c.charCodeAt(0).toString(16).toUpperCase(); });
  }
  function value(v) {
    if (typeof v === 'string') return v;
    if (typeof v === 'number' && isFinite(v)) return String(v);
    if (typeof v === 'bigint' || typeof v === 'boolean') return String(v);
    return '';
  }
  var qs = {
    unescape: unescape,
    escape: escape,
    parse: function (text, sep, eq, options) {
      var out = Object.create(null);
      if (typeof text !== 'string' || text === '') return out;
      var max = options && typeof options.maxKeys === 'number' ? options.maxKeys : 1000;
      var decode = options && typeof options.decodeURIComponent === 'function' ? options.decodeURIComponent : unescape;
      var pieces = text.split(sep || '&');
      if (max > 0) pieces = pieces.slice(0, max);
      pieces.forEach(function (piece) {
        if (piece === '') return;
        var at = piece.indexOf(eq || '=');
        var key = decode(at < 0 ? piece : piece.slice(0, at));
        var val = at < 0 ? '' : decode(piece.slice(at + (eq || '=').length));
        if (!Object.prototype.hasOwnProperty.call(out, key)) out[key] = val;
        else if (Array.isArray(out[key])) out[key].push(val);
        else out[key] = [out[key], val];
      });
      return out;
    },
    stringify: function (object, sep, eq, options) {
      var encode = options && typeof options.encodeURIComponent === 'function' ? options.encodeURIComponent : escape;
      if (object === null || typeof object !== 'object') return '';
      return Object.keys(object).map(function (key) {
        var v = object[key];
        var k = encode(value(key)) + (eq || '=');
        if (Array.isArray(v)) return v.map(function (item) { return k + encode(value(item)); }).join(sep || '&');
        return k + encode(value(v));
      }).filter(function (part) { return part !== ''; }).join(sep || '&');
    },
  };
  qs.decode = qs.parse;
  qs.encode = qs.stringify;
  return qs;
}`;
