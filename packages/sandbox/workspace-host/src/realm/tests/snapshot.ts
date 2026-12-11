// Inline snapshots for the test runner (18.3 step 5): a value printed as jest's
// and vitest's pretty-format prints it for a snapshot, and compared with the
// snapshot written in the test file. A snapshot kept in a file, or one not yet
// written, needs the runner to write files, which the sandbox's does not: those
// say so.

/** An expression: `function (sandbox)` that sets `sandbox.snapshotMatches`. */
export const SNAPSHOT: string = String.raw`function (sandbox) {
  // --- pretty-format, as a snapshot uses it: no function names, keys sorted, toJSON called ---

  function printString(value, options) {
    return '"' + (options.escapeString ? value.replace(/"|\\/g, '\\$&') : value) + '"';
  }
  function printBasic(value, options) {
    if (value === true || value === false) return String(value);
    if (value === undefined) return 'undefined';
    if (value === null) return 'null';
    var type = typeof value;
    if (type === 'number') return Object.is(value, -0) ? '-0' : String(value);
    if (type === 'bigint') return String(value) + 'n';
    if (type === 'string') return printString(value, options);
    if (type === 'function') return '[Function]';
    if (type === 'symbol') return value.toString();
    var tag = Object.prototype.toString.call(value);
    if (tag === '[object WeakMap]') return 'WeakMap {}';
    if (tag === '[object WeakSet]') return 'WeakSet {}';
    if (tag === '[object Date]') return isNaN(value.getTime()) ? 'Date { NaN }' : value.toISOString();
    if (tag === '[object Error]' || value instanceof Error) return '[' + Error.prototype.toString.call(value) + ']';
    if (tag === '[object RegExp]') return options.escapeRegex ? String(value).replace(/[\\^$*+?.()|[\]{}]/g, '\\$&') : String(value);
    return null;
  }
  function constructorName(value) {
    return (typeof value.constructor === 'function' && value.constructor.name) || 'Object';
  }
  function keysOf(value) {
    var keys = Object.keys(value).sort();
    Object.getOwnPropertySymbols(value).forEach(function (symbol) {
      if (Object.getOwnPropertyDescriptor(value, symbol).enumerable) keys.push(symbol);
    });
    return keys;
  }
  function printList(items, open, close, indentation, refs, options, printItem) {
    if (items.length === 0) return open + close;
    var inner = indentation + '  ';
    var lines = [];
    // A hole in an array prints as nothing before its comma.
    for (var i = 0; i < items.length; i++) lines.push(inner + (i in items ? printItem(items[i], inner) : '') + ',');
    return open + '\n' + lines.join('\n') + '\n' + indentation + close;
  }
  function print(value, indentation, refs, options) {
    var basic = printBasic(value, options);
    if (basic !== null) return basic;
    if (refs.indexOf(value) >= 0) return '[Circular]';
    if (typeof value.toJSON === 'function') return print(value.toJSON(), indentation, refs, options);
    var nested = refs.concat([value]);
    var tag = Object.prototype.toString.call(value);
    var element = function (item, inner) { return print(item, inner, nested, options); };
    if (tag === '[object Arguments]') return printList(Array.prototype.slice.call(value), (options.printBasicPrototype ? 'Arguments ' : '') + '[', ']', indentation, nested, options, element);
    if (Array.isArray(value) || ArrayBuffer.isView(value) && !(value instanceof DataView)) {
      var name = constructorName(value);
      return printList(Array.prototype.slice.call(value), (name === 'Array' && !options.printBasicPrototype ? '' : name + ' ') + '[', ']', indentation, nested, options, element);
    }
    if (tag === '[object Map]') {
      return printList(Array.from(value.entries()), 'Map {', '}', indentation, nested, options, function (entry, inner) {
        return print(entry[0], inner, nested, options) + ' => ' + print(entry[1], inner, nested, options);
      });
    }
    if (tag === '[object Set]') return printList(Array.from(value.values()), 'Set {', '}', indentation, nested, options, element);
    var named = constructorName(value);
    var open = (named === 'Object' && !options.printBasicPrototype ? '' : named + ' ') + '{';
    return printList(keysOf(value), open, '}', indentation, nested, options, function (key, inner) {
      return print(key, inner, nested, options) + ': ' + print(value[key], inner, nested, options);
    });
  }
  function prettyFormat(value, options) {
    return print(value, '', [], options);
  }

  // How the snapshot of today's jest and vitest prints, then how older ones did ("Object {", escaped quotes).
  var FORMATS = [
    { printBasicPrototype: false, escapeString: false, escapeRegex: false },
    { printBasicPrototype: true, escapeString: true, escapeRegex: false },
  ];

  // An inline snapshot as the test file has it: without the indentation of its template literal.
  function stripIndentation(snapshot) {
    var match = /^\n(\s+)/.exec(snapshot);
    if (match === null) return snapshot;
    var indentation = match[1];
    var lines = snapshot.split('\n');
    if (lines.length <= 2 || lines[0].trim() !== '' || lines[lines.length - 1].trim() !== '') return snapshot;
    for (var i = 1; i < lines.length - 1; i++) {
      if (lines[i] === '') continue;
      if (lines[i].indexOf(indentation) !== 0) return snapshot;
      lines[i] = lines[i].slice(indentation.length);
    }
    lines[lines.length - 1] = '';
    return lines.join('\n');
  }
  function withoutOuterBreaks(text) {
    var out = text.replace(/\r\n/g, '\n');
    if (out.charAt(0) === '\n') out = out.slice(1);
    if (out.charAt(out.length - 1) === '\n') out = out.slice(0, -1);
    return out;
  }

  // Whether value prints as the inline snapshot, in any of the formats: { pass, printed }.
  sandbox.snapshotMatches = function (values, snapshot) {
    var wanted = withoutOuterBreaks(stripIndentation(String(snapshot)));
    var printed = null;
    for (var f = 0; f < FORMATS.length; f++) {
      for (var v = 0; v < values.length; v++) {
        var text = prettyFormat(values[v], FORMATS[f]);
        if (printed === null) printed = text;
        if (text === wanted) return { pass: true, printed: text, wanted: wanted };
      }
    }
    return { pass: false, printed: printed, wanted: wanted };
  };
  sandbox.prettyFormat = function (value) { return prettyFormat(value, FORMATS[0]); };
}`;
