// node:util in the test runner (18.3 step 5): format and inspect as Node
// shows values (close to it, not byte for byte), promisify, callbackify,
// types, deprecate, inherits and the rest of what tests reach for.

/** A built-in module of the runner: `function (require, sandbox)` returning its exports. */
export const NODE_UTIL: string = String.raw`function (require, sandbox) {
  var custom = Symbol.for('nodejs.util.inspect.custom');
  var promisifyCustom = Symbol.for('nodejs.util.promisify.custom');
  var tag = function (value) { return Object.prototype.toString.call(value); };
  var hasOwn = function (value, key) { return Object.prototype.hasOwnProperty.call(value, key); };

  var types = {
    isDate: function (v) { return v instanceof Date; },
    isRegExp: function (v) { return v instanceof RegExp; },
    isMap: function (v) { return v instanceof Map; },
    isSet: function (v) { return v instanceof Set; },
    isWeakMap: function (v) { return v instanceof WeakMap; },
    isWeakSet: function (v) { return v instanceof WeakSet; },
    isPromise: function (v) { return v instanceof Promise; },
    isTypedArray: function (v) { return ArrayBuffer.isView(v) && !(v instanceof DataView); },
    isDataView: function (v) { return v instanceof DataView; },
    isArrayBuffer: function (v) { return v instanceof ArrayBuffer; },
    isSharedArrayBuffer: function (v) { return typeof SharedArrayBuffer !== 'undefined' && v instanceof SharedArrayBuffer; },
    isAnyArrayBuffer: function (v) { return v instanceof ArrayBuffer || (typeof SharedArrayBuffer !== 'undefined' && v instanceof SharedArrayBuffer); },
    isArrayBufferView: function (v) { return ArrayBuffer.isView(v); },
    isNativeError: function (v) { return v instanceof Error; },
    isAsyncFunction: function (v) { return typeof v === 'function' && (tag(v) === '[object AsyncFunction]' || tag(v) === '[object AsyncGeneratorFunction]'); },
    isGeneratorFunction: function (v) { return typeof v === 'function' && (tag(v) === '[object GeneratorFunction]' || tag(v) === '[object AsyncGeneratorFunction]'); },
    isGeneratorObject: function (v) { return tag(v) === '[object Generator]'; },
    isArgumentsObject: function (v) { return tag(v) === '[object Arguments]'; },
    isBoxedPrimitive: function (v) { return v instanceof Number || v instanceof String || v instanceof Boolean || (typeof v === 'object' && v !== null && (tag(v) === '[object BigInt]' || tag(v) === '[object Symbol]')); },
    isNumberObject: function (v) { return v instanceof Number; },
    isStringObject: function (v) { return v instanceof String; },
    isBooleanObject: function (v) { return v instanceof Boolean; },
    isBigIntObject: function (v) { return typeof v === 'object' && v !== null && tag(v) === '[object BigInt]'; },
    isSymbolObject: function (v) { return typeof v === 'object' && v !== null && tag(v) === '[object Symbol]'; },
    isMapIterator: function (v) { return tag(v) === '[object Map Iterator]'; },
    isSetIterator: function (v) { return tag(v) === '[object Set Iterator]'; },
    isWeakRef: function (v) { return typeof WeakRef !== 'undefined' && v instanceof WeakRef; },
    isModuleNamespaceObject: function (v) { return tag(v) === '[object Module]'; },
    isExternal: function () { return false; },
    isProxy: sandbox.unavailable('util.types.isProxy', 'the engine does not tell a proxy from its target'),
    isKeyObject: function () { return false; },
    isCryptoKey: function () { return false; },
  };
  ['Uint8Array', 'Uint8ClampedArray', 'Uint16Array', 'Uint32Array', 'Int8Array', 'Int16Array', 'Int32Array', 'Float32Array', 'Float64Array', 'BigInt64Array', 'BigUint64Array'].forEach(function (name) {
    types['is' + name] = function (v) { return typeof globalThis[name] === 'function' && v instanceof globalThis[name]; };
  });

  // --- inspect ------------------------------------------------------------------------

  var IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
  function quote(text) {
    var q = text.indexOf("'") < 0 ? "'" : text.indexOf('"') < 0 ? '"' : text.indexOf('\u0060') < 0 ? '\u0060' : "'";
    var escaped = text.replace(/[\\\n\r\t\b\f\v\u0000-\u001f\u007f]/g, function (c) {
      switch (c) {
        case '\\': return '\\\\';
        case '\n': return '\\n';
        case '\r': return '\\r';
        case '\t': return '\\t';
        case '\b': return '\\b';
        case '\f': return '\\f';
        case '\v': return '\\v';
      }
      return '\\x' + (c.charCodeAt(0) < 16 ? '0' : '') + c.charCodeAt(0).toString(16).toUpperCase();
    });
    if (q === "'" ) escaped = escaped.replace(/'/g, "\\'");
    return q + escaped + q;
  }
  function keyText(key) {
    if (typeof key === 'symbol') return '[' + key.toString() + ']';
    return IDENTIFIER.test(key) ? key : quote(key);
  }
  function constructorName(value) {
    var proto = Object.getPrototypeOf(value);
    if (proto === null) return null;
    var ctor = proto.constructor;
    return typeof ctor === 'function' && typeof ctor.name === 'string' && ctor.name !== '' ? ctor.name : 'Object';
  }
  function functionText(fn) {
    var source = '';
    try { source = Function.prototype.toString.call(fn); } catch (error) { source = ''; }
    var name = fn.name ? String(fn.name) : '';
    if (/^class[\s{]/.test(source)) {
      var base = Object.getPrototypeOf(fn);
      return '[class ' + (name || '(anonymous)') + (base && base.name ? ' extends ' + base.name : '') + ']';
    }
    var kind = types.isAsyncFunction(fn) ? (types.isGeneratorFunction(fn) ? 'AsyncGeneratorFunction' : 'AsyncFunction') : types.isGeneratorFunction(fn) ? 'GeneratorFunction' : 'Function';
    return '[' + kind + (name ? ': ' + name : ' (anonymous)') + ']';
  }
  function errorText(error) {
    var stack = typeof error.stack === 'string' && error.stack !== '' ? error.stack : '';
    var head = (error.name || 'Error') + (error.message ? ': ' + error.message : '');
    // QuickJS's stack is the frames only; Node's begins with the name and message.
    if (stack === '') return '[' + head + ']';
    return stack.indexOf(head) === 0 ? stack.replace(/\n$/, '') : head + '\n' + stack.replace(/\n$/, '');
  }

  function inspect(value, options) {
    var opts = { depth: 2, colors: false, showHidden: false, breakLength: 80, compact: 3, sorted: false, maxArrayLength: 100, maxStringLength: 10000, customInspect: true, getters: false };
    if (typeof options === 'boolean') opts.showHidden = options;
    else if (options !== null && typeof options === 'object') Object.keys(options).forEach(function (key) { opts[key] = options[key]; });
    if (arguments.length > 2 && arguments[2] !== undefined) opts.depth = arguments[2];
    var seen = [];
    var circular = new Map();
    return show(value, 0, opts, seen, circular);
  }

  function show(value, level, opts, seen, circular) {
    switch (typeof value) {
      case 'string': {
        var text = value.length > opts.maxStringLength ? value.slice(0, opts.maxStringLength) : value;
        var more = value.length > opts.maxStringLength ? "... " + (value.length - opts.maxStringLength) + ' more characters' : '';
        return quote(text) + more;
      }
      case 'number': return Object.is(value, -0) ? '-0' : String(value);
      case 'bigint': return String(value) + 'n';
      case 'boolean': return String(value);
      case 'undefined': return 'undefined';
      case 'symbol': return value.toString();
    }
    if (value === null) return 'null';
    if (opts.customInspect && typeof value[custom] === 'function' && value[custom] !== inspect) {
      var depthLeft = opts.depth === null || opts.depth === Infinity ? opts.depth : opts.depth - level;
      var produced = value[custom](depthLeft, Object.assign({}, opts, { depth: depthLeft, stylize: function (t) { return t; } }), inspect);
      if (produced !== value) return typeof produced === 'string' ? produced : show(produced, level, opts, seen, circular);
    }
    if (seen.indexOf(value) >= 0) {
      if (!circular.has(value)) circular.set(value, circular.size + 1);
      return '[Circular *' + circular.get(value) + ']';
    }
    if (typeof value === 'function') {
      var base = functionText(value);
      var fnKeys = Object.keys(value);
      if (fnKeys.length === 0) return base;
      return wrap(value, base, '{', '}', entries(value, fnKeys, level, opts, seen, circular), level, opts, circular);
    }
    if (value instanceof Error) {
      var errKeys = Object.keys(value).filter(function (k) { return k !== 'stack' && k !== 'message'; });
      var errHead = errorText(value);
      if (errKeys.length === 0 || (opts.depth !== null && level > opts.depth)) return errHead;
      return wrap(value, errHead, '{', '}', entries(value, errKeys, level, opts, seen, circular), level, opts, circular);
    }
    if (value instanceof Date) return isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString();
    if (value instanceof RegExp) return String(value);
    if (value instanceof Number || value instanceof String || value instanceof Boolean) return '[' + constructorName(value) + ': ' + show(value.valueOf(), level, opts, seen, circular) + ']';
    if (value instanceof Promise) return 'Promise { <unknown> }';
    if (value instanceof WeakMap || value instanceof WeakSet) return constructorName(value) + ' { <items unknown> }';
    var name = constructorName(value);
    var prefix = name === null ? '[Object: null prototype] ' : name === 'Object' ? '' : name + ' ';
    if (opts.depth !== null && level > opts.depth) {
      return Array.isArray(value) ? '[Array]' : '[' + (name === null ? 'Object: null prototype' : name) + ']';
    }
    seen.push(value);
    try {
      var keys = Object.keys(value);
      if (opts.showHidden) keys = Object.getOwnPropertyNames(value);
      keys = keys.concat(Object.getOwnPropertySymbols(value).filter(function (s) { return Object.prototype.propertyIsEnumerable.call(value, s); }));
      if (opts.sorted) keys.sort();
      var items = [];
      if (Array.isArray(value)) {
        var holes = 0;
        var shown = 0;
        for (var i = 0; i < value.length && shown < opts.maxArrayLength; i++) {
          if (!hasOwn(value, i)) { holes++; continue; }
          if (holes > 0) { items.push('<' + holes + ' empty item' + (holes > 1 ? 's' : '') + '>'); holes = 0; shown++; }
          items.push(show(value[i], level + 1, opts, seen, circular));
          shown++;
        }
        if (holes > 0) items.push('<' + holes + ' empty item' + (holes > 1 ? 's' : '') + '>');
        if (value.length > i) items.push('... ' + (value.length - i) + ' more item' + (value.length - i > 1 ? 's' : ''));
        keys = keys.filter(function (k) { return typeof k === 'symbol' || !/^(0|[1-9][0-9]*)$/.test(k); });
        items = items.concat(entries(value, keys, level, opts, seen, circular));
        return wrap(value, name === 'Array' ? '' : name + '(' + value.length + ')', '[', ']', items, level, opts, circular);
      }
      if (ArrayBuffer.isView(value) && !(value instanceof DataView)) {
        if (typeof value.readUInt8 === 'function' && name === 'Buffer') {
          var hex = [];
          for (var b = 0; b < Math.min(value.length, 50); b++) hex.push((value[b] < 16 ? '0' : '') + value[b].toString(16));
          return '<Buffer' + (hex.length ? ' ' + hex.join(' ') : '') + (value.length > 50 ? ' ... ' + (value.length - 50) + ' more bytes' : '') + '>';
        }
        for (var t = 0; t < Math.min(value.length, opts.maxArrayLength); t++) items.push(show(value[t], level + 1, opts, seen, circular));
        if (value.length > opts.maxArrayLength) items.push('... ' + (value.length - opts.maxArrayLength) + ' more items');
        return wrap(value, name + '(' + value.length + ')', '[', ']', items, level, opts, circular);
      }
      if (value instanceof ArrayBuffer) {
        var bytes = new Uint8Array(value);
        var hexes = [];
        for (var a = 0; a < Math.min(bytes.length, 50); a++) hexes.push((bytes[a] < 16 ? '0' : '') + bytes[a].toString(16));
        return 'ArrayBuffer { [Uint8Contents]: <' + hexes.join(' ') + (bytes.length > 50 ? ' ... ' + (bytes.length - 50) + ' more bytes' : '') + '>, byteLength: ' + bytes.length + ' }';
      }
      if (value instanceof Map) {
        value.forEach(function (v, k) { items.push(show(k, level + 1, opts, seen, circular) + ' => ' + show(v, level + 1, opts, seen, circular)); });
        return wrap(value, name + '(' + value.size + ')', '{', '}', items.concat(entries(value, keys, level, opts, seen, circular)), level, opts, circular);
      }
      if (value instanceof Set) {
        value.forEach(function (v) { items.push(show(v, level + 1, opts, seen, circular)); });
        return wrap(value, name + '(' + value.size + ')', '{', '}', items.concat(entries(value, keys, level, opts, seen, circular)), level, opts, circular);
      }
      if (types.isArgumentsObject(value)) {
        for (var g = 0; g < value.length; g++) items.push(show(value[g], level + 1, opts, seen, circular));
        return wrap(value, '[Arguments]', '[', ']', items, level, opts, circular);
      }
      var label = prefix.trim();
      var toStringTag = value[Symbol.toStringTag];
      if (typeof toStringTag === 'string' && toStringTag !== '' && toStringTag !== name) label = (label === '' ? 'Object' : label) + ' [' + toStringTag + ']';
      return wrap(value, label, '{', '}', entries(value, keys, level, opts, seen, circular), level, opts, circular);
    } finally {
      seen.pop();
    }
  }

  function entries(value, keys, level, opts, seen, circular) {
    return keys.map(function (key) {
      var descriptor = Object.getOwnPropertyDescriptor(value, key);
      var shown;
      if (descriptor !== undefined && (descriptor.get || descriptor.set)) {
        shown = descriptor.get && descriptor.set ? '[Getter/Setter]' : descriptor.get ? '[Getter]' : '[Setter]';
        if (opts.getters && descriptor.get) {
          try { shown = '[Getter: ' + show(descriptor.get.call(value), level + 1, opts, seen, circular) + ']'; } catch (error) { shown = '[Getter: <Inspection threw>]'; }
        }
      } else {
        shown = show(value[key], level + 1, opts, seen, circular);
      }
      return keyText(key) + ': ' + shown;
    });
  }

  function wrap(value, label, open, close, items, level, opts, circular) {
    var ref = circular.has(value) ? '<ref *' + circular.get(value) + '> ' : '';
    var head = ref + (label === '' ? '' : label + ' ');
    if (items.length === 0) return head + (open === '[' ? '[]' : label !== '' && open === '{' && !/^\[/.test(label) && head.trim() !== label ? '{}' : '{}');
    var total = head.length + 4;
    var multiline = false;
    for (var i = 0; i < items.length; i++) { total += items[i].length + 2; if (items[i].indexOf('\n') >= 0) multiline = true; }
    if (!multiline && total <= opts.breakLength && opts.compact !== false) return head + open + ' ' + items.join(', ') + ' ' + close;
    var indent = '  ';
    var lines = items.map(function (item) { return indent + item.split('\n').join('\n' + indent); });
    return head + open + '\n' + lines.join(',\n') + '\n' + close;
  }

  inspect.custom = custom;
  inspect.defaultOptions = { depth: 2, colors: false, showHidden: false, breakLength: 80 };
  inspect.colors = {};
  inspect.styles = {};

  // --- format ---------------------------------------------------------------------------

  function formatWithOptions(options, first) {
    var args = Array.prototype.slice.call(arguments, 1);
    var out = '';
    var rest = 0;
    if (typeof first === 'string') {
      rest = 1;
      var text = first;
      var i = 0;
      while (i < text.length) {
        var c = text.charAt(i);
        if (c === '%' && i + 1 < text.length) {
          var spec = text.charAt(i + 1);
          if (spec === '%') { out += '%'; i += 2; continue; }
          if ('sdifjoOc'.indexOf(spec) >= 0) {
            if (rest >= args.length) { out += c + spec; i += 2; continue; }
            var arg = args[rest++];
            switch (spec) {
              case 's':
                out += typeof arg === 'string' ? arg : typeof arg === 'bigint' ? arg + 'n' : typeof arg === 'symbol' ? arg.toString() : typeof arg === 'object' && arg !== null && !(arg instanceof Error) && (typeof arg.toString !== 'function' || arg.toString === Object.prototype.toString || arg.toString === Array.prototype.toString) ? inspect(arg, Object.assign({}, options, { depth: 0 })) : arg instanceof Error ? errorText(arg) : String(arg);
                break;
              case 'd': out += typeof arg === 'bigint' ? arg + 'n' : typeof arg === 'symbol' ? 'NaN' : String(Number(arg)); break;
              case 'i': out += typeof arg === 'bigint' ? arg + 'n' : typeof arg === 'symbol' ? 'NaN' : String(parseInt(arg, 10)); break;
              case 'f': out += typeof arg === 'symbol' ? 'NaN' : String(parseFloat(arg)); break;
              case 'j': try { out += JSON.stringify(arg); } catch (error) { out += '[Circular]'; } break;
              case 'o': out += inspect(arg, Object.assign({}, options, { showHidden: true, depth: 4 })); break;
              case 'O': out += inspect(arg, options); break;
              case 'c': break;
            }
            i += 2;
            continue;
          }
        }
        out += c;
        i++;
      }
    }
    for (; rest < args.length; rest++) {
      var item = args[rest];
      out += (out === '' && rest === 0 ? '' : ' ') + (typeof item === 'string' ? item : inspect(item, options));
    }
    return out;
  }
  function format() { return formatWithOptions.apply(null, [{}].concat(Array.prototype.slice.call(arguments))); }

  // --- functions --------------------------------------------------------------------------

  function promisify(original) {
    if (typeof original !== 'function') throw sandbox.typeError('ERR_INVALID_ARG_TYPE', 'The "original" argument must be of type function. Received ' + sandbox.describeType(original));
    if (typeof original[promisifyCustom] === 'function') return original[promisifyCustom];
    function promisified() {
      var self = this;
      var args = Array.prototype.slice.call(arguments);
      return new Promise(function (resolve, reject) {
        original.apply(self, args.concat([function (error, value) {
          if (error) reject(error);
          else if (arguments.length > 2) resolve(Array.prototype.slice.call(arguments, 1));
          else resolve(value);
        }]));
      });
    }
    Object.setPrototypeOf(promisified, Object.getPrototypeOf(original));
    Object.defineProperty(promisified, promisifyCustom, { value: promisified, enumerable: false, writable: false, configurable: true });
    return Object.defineProperties(promisified, Object.getOwnPropertyDescriptors(original));
  }
  promisify.custom = promisifyCustom;

  function callbackify(original) {
    return function () {
      var args = Array.prototype.slice.call(arguments);
      var callback = args.pop();
      if (typeof callback !== 'function') throw sandbox.typeError('ERR_INVALID_ARG_TYPE', 'The last argument must be of type function. Received ' + sandbox.describeType(callback));
      original.apply(this, args).then(function (value) {
        sandbox.queueMicrotask(function () { callback(null, value); });
      }, function (reason) {
        var error = reason;
        if (!reason) { error = new Error('Promise was rejected with a falsy value'); error.code = 'ERR_FALSY_VALUE_REJECTION'; error.reason = reason; }
        sandbox.queueMicrotask(function () { callback(error); });
      });
    };
  }

  var warned = {};
  function deprecate(fn, message, code) {
    if (typeof fn !== 'function') throw sandbox.typeError('ERR_INVALID_ARG_TYPE', 'The "fn" argument must be of type function. Received ' + sandbox.describeType(fn));
    function deprecated() {
      var key = code === undefined ? message : code;
      if (!warned[key]) {
        warned[key] = true;
        require('process').emitWarning(message, 'DeprecationWarning', code);
      }
      return new.target ? Reflect.construct(fn, arguments, new.target) : fn.apply(this, arguments);
    }
    Object.setPrototypeOf(deprecated, fn);
    if (fn.prototype) deprecated.prototype = fn.prototype;
    return deprecated;
  }

  function inherits(ctor, superCtor) {
    if (ctor === undefined || ctor === null) throw sandbox.typeError('ERR_INVALID_ARG_TYPE', 'The "ctor" argument must be of type function. Received ' + sandbox.describeType(ctor));
    if (superCtor === undefined || superCtor === null || superCtor.prototype === undefined) throw sandbox.typeError('ERR_INVALID_ARG_TYPE', 'The "superCtor.prototype" property must be of type object. Received undefined');
    Object.defineProperty(ctor, 'super_', { value: superCtor, writable: true, configurable: true });
    Object.setPrototypeOf(ctor.prototype, superCtor.prototype);
  }

  var STYLES = { bold: [1, 22], dim: [2, 22], italic: [3, 23], underline: [4, 24], inverse: [7, 27], hidden: [8, 28], strikethrough: [9, 29], red: [31, 39], green: [32, 39], yellow: [33, 39], blue: [34, 39], magenta: [35, 39], cyan: [36, 39], white: [37, 39], gray: [90, 39], grey: [90, 39], black: [30, 39], reset: [0, 0] };

  var util = {
    format: format,
    formatWithOptions: formatWithOptions,
    inspect: inspect,
    promisify: promisify,
    callbackify: callbackify,
    deprecate: deprecate,
    inherits: inherits,
    types: types,
    isDeepStrictEqual: function (a, b) { require('assert'); return sandbox.isDeepEqual(a, b, true); },
    TextEncoder: sandbox.TextEncoder,
    TextDecoder: sandbox.TextDecoder,
    // Node logs a section only when NODE_DEBUG names it, and the sandbox's environment names none.
    debuglog: function () { var log = function () {}; log.enabled = false; return log; },
    stripVTControlCharacters: function (text) { return String(text).replace(/\u001b\[[0-9;]*[A-Za-z]/g, ''); },
    styleText: function (format, text) {
      var formats = Array.isArray(format) ? format : [format];
      return formats.reduceRight(function (inner, name) {
        var codes = STYLES[name];
        if (codes === undefined) throw sandbox.typeError('ERR_INVALID_ARG_VALUE', 'The argument "format" must be one of: ' + Object.keys(STYLES).join(', ') + '. Received ' + JSON.stringify(name));
        return '\u001b[' + codes[0] + 'm' + inner + '\u001b[' + codes[1] + 'm';
      }, String(text));
    },
    toUSVString: function (text) { return String(text).replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?:[^\ud800-\udbff]|^)[\udc00-\udfff]/g, function (m) { return m.length === 2 ? m.charAt(0) + '�' : '�'; }); },
    getSystemErrorName: function (errno) { return { '-2': 'ENOENT', '-21': 'EISDIR', '-20': 'ENOTDIR', '-17': 'EEXIST', '-39': 'ENOTEMPTY', '-30': 'EROFS', '-22': 'EINVAL', '-13': 'EACCES' }[String(errno)] || 'Unknown system error ' + errno; },
    isArray: Array.isArray,
    isBoolean: function (v) { return typeof v === 'boolean'; },
    isBuffer: function (v) { return require('buffer').Buffer.isBuffer(v); },
    isDate: types.isDate,
    isError: function (v) { return v instanceof Error; },
    isFunction: function (v) { return typeof v === 'function'; },
    isNull: function (v) { return v === null; },
    isNullOrUndefined: function (v) { return v === null || v === undefined; },
    isNumber: function (v) { return typeof v === 'number'; },
    isObject: function (v) { return v !== null && typeof v === 'object'; },
    isPrimitive: function (v) { return v === null || (typeof v !== 'object' && typeof v !== 'function'); },
    isRegExp: types.isRegExp,
    isString: function (v) { return typeof v === 'string'; },
    isSymbol: function (v) { return typeof v === 'symbol'; },
    isUndefined: function (v) { return v === undefined; },
    parseArgs: sandbox.unavailable('util.parseArgs', 'the sandbox\'s node:util does not parse command lines'),
    parseEnv: sandbox.unavailable('util.parseEnv', 'the sandbox has no environment files'),
    aborted: sandbox.unavailable('util.aborted', 'the sandbox\'s node:util does not track aborts'),
    transferableAbortSignal: sandbox.unavailable('util.transferableAbortSignal', 'the sandbox has no workers to transfer to'),
    getCallSite: sandbox.unavailable('util.getCallSite', 'the engine does not give call sites'),
    MIMEType: sandbox.unavailable('util.MIMEType', 'the sandbox\'s node:util does not parse MIME types'),
  };
  sandbox.inspect = inspect;
  sandbox.format = format;
  return util;
}`;
