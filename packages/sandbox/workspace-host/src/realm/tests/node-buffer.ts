// node:buffer in the test runner (18.3 step 5): `Buffer` as a Uint8Array with
// Node's encodings (utf8, hex, base64, base64url, latin1/binary, ascii,
// utf16le/ucs2), its reads and writes of numbers, and its comparisons.

/** A built-in module of the runner: `function (require, sandbox)` returning its exports. */
export const NODE_BUFFER: string = String.raw`function (require, sandbox) {
  var ENCODINGS = ['utf8', 'utf-8', 'hex', 'base64', 'base64url', 'latin1', 'binary', 'ascii', 'utf16le', 'utf-16le', 'ucs2', 'ucs-2'];

  function normal(encoding) {
    if (encoding === undefined || encoding === null) return 'utf8';
    var lower = String(encoding).toLowerCase();
    switch (lower) {
      case 'utf8': case 'utf-8': return 'utf8';
      case 'hex': return 'hex';
      case 'base64': return 'base64';
      case 'base64url': return 'base64url';
      case 'latin1': case 'binary': return 'latin1';
      case 'ascii': return 'ascii';
      case 'utf16le': case 'utf-16le': case 'ucs2': case 'ucs-2': return 'utf16le';
    }
    throw sandbox.typeError('ERR_UNKNOWN_ENCODING', 'Unknown encoding: ' + encoding);
  }

  // The web's forgiving base64: whitespace is dropped, and anything else outside the alphabet is refused.
  function atob(text) {
    if (arguments.length === 0) throw sandbox.typeError('ERR_MISSING_ARGS', 'The "data" argument must be specified');
    var data = String(text).replace(/[\t\n\f\r ]/g, '');
    if (data.length % 4 === 0) data = data.replace(/==?$/, '');
    if (data.length % 4 === 1 || /[^A-Za-z0-9+\/]/.test(data)) throw sandbox.DOMException('Invalid character', 'InvalidCharacterError');
    return decode(sandbox.fromBase64(data), 'latin1');
  }
  function encode(text, encoding) {
    switch (normal(encoding)) {
      case 'utf8': return sandbox.utf8(text);
      case 'hex': {
        var bytes = [];
        for (var i = 0; i + 1 < text.length; i += 2) {
          var byte = parseInt(text.substr(i, 2), 16);
          if (isNaN(byte)) break;
          bytes.push(byte);
        }
        return new Uint8Array(bytes);
      }
      case 'base64': case 'base64url': return sandbox.fromBase64(text);
      case 'latin1': case 'ascii': {
        var out = new Uint8Array(text.length);
        for (var j = 0; j < text.length; j++) out[j] = text.charCodeAt(j) & 0xff;
        return out;
      }
      case 'utf16le': {
        var wide = new Uint8Array(text.length * 2);
        for (var k = 0; k < text.length; k++) { var code = text.charCodeAt(k); wide[k * 2] = code & 0xff; wide[k * 2 + 1] = code >> 8; }
        return wide;
      }
    }
  }

  function decode(bytes, encoding) {
    switch (normal(encoding)) {
      case 'utf8': return sandbox.fromUtf8(bytes);
      case 'hex': {
        var hex = [];
        for (var i = 0; i < bytes.length; i++) hex.push((bytes[i] < 16 ? '0' : '') + bytes[i].toString(16));
        return hex.join('');
      }
      case 'base64': return sandbox.toBase64(bytes, false);
      case 'base64url': return sandbox.toBase64(bytes, true);
      case 'latin1': case 'ascii': {
        var mask = normal(encoding) === 'ascii' ? 0x7f : 0xff;
        var parts = [];
        for (var j = 0; j < bytes.length; j += 4096) {
          var chunk = [];
          for (var c = j; c < Math.min(bytes.length, j + 4096); c++) chunk.push(bytes[c] & mask);
          parts.push(String.fromCharCode.apply(null, chunk));
        }
        return parts.join('');
      }
      case 'utf16le': {
        var text = '';
        for (var k = 0; k + 1 < bytes.length; k += 2) text += String.fromCharCode(bytes[k] | (bytes[k + 1] << 8));
        return text;
      }
    }
  }

  function bound(value, length, fallback) {
    if (value === undefined) return fallback;
    var n = Math.trunc(Number(value)) || 0;
    if (n < 0) n += length;
    return Math.max(0, Math.min(length, n));
  }

  class Buffer extends Uint8Array {
    static from(value, encodingOrOffset, length) {
      if (typeof value === 'string') return Buffer._wrap(encode(value, encodingOrOffset));
      if (value instanceof ArrayBuffer || (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer)) {
        var offset = encodingOrOffset === undefined ? 0 : Number(encodingOrOffset);
        var size = length === undefined ? value.byteLength - offset : Number(length);
        return new Buffer(value, offset, size);
      }
      if (ArrayBuffer.isView(value)) {
        var copy = new Buffer(value.byteLength === undefined ? value.length : value.length);
        for (var i = 0; i < value.length; i++) copy[i] = value[i];
        return copy;
      }
      if (Array.isArray(value)) {
        var fromArray = new Buffer(value.length);
        for (var j = 0; j < value.length; j++) fromArray[j] = value[j];
        return fromArray;
      }
      if (value !== null && typeof value === 'object') {
        if (value.type === 'Buffer' && Array.isArray(value.data)) return Buffer.from(value.data);
        if (typeof value.length === 'number') return Buffer.from(Array.prototype.slice.call(value));
        if (typeof value.valueOf === 'function' && value.valueOf() !== value) return Buffer.from(value.valueOf(), encodingOrOffset, length);
        if (typeof value[Symbol.toPrimitive] === 'function') return Buffer.from(value[Symbol.toPrimitive]('string'), encodingOrOffset);
      }
      throw sandbox.typeError('ERR_INVALID_ARG_TYPE', 'The first argument must be of type string or an instance of Buffer, ArrayBuffer, or Array or an Array-like Object. Received ' + sandbox.describeType(value));
    }
    static _wrap(bytes) { return new Buffer(bytes.buffer, bytes.byteOffset, bytes.byteLength); }
    static alloc(size, fill, encoding) {
      var buffer = new Buffer(size);
      if (fill !== undefined && fill !== 0) buffer.fill(fill, 0, size, encoding);
      return buffer;
    }
    static allocUnsafe(size) { return new Buffer(size); }
    static allocUnsafeSlow(size) { return new Buffer(size); }
    static isBuffer(value) { return value instanceof Buffer; }
    static isEncoding(encoding) { return typeof encoding === 'string' && ENCODINGS.indexOf(encoding.toLowerCase()) >= 0; }
    static byteLength(value, encoding) {
      if (typeof value !== 'string') return value.byteLength;
      var name = typeof encoding === 'string' ? encoding.toLowerCase() : 'utf8';
      // Node gives base64 a bound from the string's length, not the decoded size.
      if (name === 'base64' || name === 'base64url') {
        var bytes = value.length;
        if (bytes > 0 && value.charCodeAt(bytes - 1) === 0x3d) bytes--;
        if (bytes > 1 && value.charCodeAt(bytes - 1) === 0x3d) bytes--;
        return (bytes * 3) >>> 2;
      }
      if (name === 'hex') return value.length >>> 1;
      return encode(value, encoding).length;
    }
    static concat(list, totalLength) {
      var total = 0;
      list.forEach(function (item) { total += item.length; });
      if (totalLength !== undefined) total = totalLength;
      var out = Buffer.alloc(total);
      var at = 0;
      for (var i = 0; i < list.length && at < total; i++) {
        var item = list[i];
        var take = Math.min(item.length, total - at);
        out.set(item.subarray(0, take), at);
        at += take;
      }
      return out;
    }
    static compare(a, b) {
      var n = Math.min(a.length, b.length);
      for (var i = 0; i < n; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
      return a.length === b.length ? 0 : a.length < b.length ? -1 : 1;
    }
    toString(encoding, start, end) {
      var from = bound(start, this.length, 0);
      var to = bound(end, this.length, this.length);
      return decode(this.subarray(from, Math.max(from, to)), encoding);
    }
    toJSON() { return { type: 'Buffer', data: Array.prototype.slice.call(this) }; }
    equals(other) { return Buffer.compare(this, other) === 0; }
    compare(target, targetStart, targetEnd, sourceStart, sourceEnd) {
      return Buffer.compare(this.subarray(sourceStart || 0, sourceEnd === undefined ? this.length : sourceEnd), target.subarray(targetStart || 0, targetEnd === undefined ? target.length : targetEnd));
    }
    subarray(start, end) {
      var from = bound(start, this.length, 0);
      var to = bound(end, this.length, this.length);
      return new Buffer(this.buffer, this.byteOffset + from, Math.max(0, to - from));
    }
    // As in Node, slice shares the bytes; it does not copy them as Uint8Array's does.
    slice(start, end) { return this.subarray(start, end); }
    write(text, offset, length, encoding) {
      if (typeof offset === 'string') { encoding = offset; offset = 0; length = undefined; }
      else if (typeof length === 'string') { encoding = length; length = undefined; }
      var at = offset === undefined ? 0 : offset;
      var bytes = encode(text, encoding);
      var n = Math.min(bytes.length, this.length - at, length === undefined ? Infinity : length);
      this.set(bytes.subarray(0, n), at);
      return n;
    }
    fill(value, offset, end, encoding) {
      if (typeof offset === 'string') { encoding = offset; offset = 0; end = this.length; }
      var from = offset === undefined ? 0 : offset;
      var to = end === undefined ? this.length : end;
      if (typeof value === 'number' || typeof value === 'boolean') {
        for (var i = from; i < to; i++) this[i] = Number(value) & 0xff;
        return this;
      }
      var bytes = typeof value === 'string' ? encode(value, encoding) : value;
      if (bytes.length === 0) { for (var z = from; z < to; z++) this[z] = 0; return this; }
      for (var j = from, k = 0; j < to; j++, k = (k + 1) % bytes.length) this[j] = bytes[k];
      return this;
    }
    copy(target, targetStart, sourceStart, sourceEnd) {
      var at = targetStart || 0;
      var from = sourceStart || 0;
      var to = Math.min(sourceEnd === undefined ? this.length : sourceEnd, this.length, from + target.length - at);
      if (to <= from) return 0;
      target.set(this.subarray(from, to), at);
      return to - from;
    }
    indexOf(value, byteOffset, encoding) {
      if (typeof byteOffset === 'string') { encoding = byteOffset; byteOffset = 0; }
      var from = byteOffset === undefined ? 0 : byteOffset < 0 ? Math.max(0, this.length + byteOffset) : byteOffset;
      if (typeof value === 'number') return Uint8Array.prototype.indexOf.call(this, value & 0xff, from);
      var needle = typeof value === 'string' ? encode(value, encoding) : value;
      if (needle.length === 0) return Math.min(from, this.length);
      outer: for (var i = from; i <= this.length - needle.length; i++) {
        for (var j = 0; j < needle.length; j++) if (this[i + j] !== needle[j]) continue outer;
        return i;
      }
      return -1;
    }
    lastIndexOf(value, byteOffset, encoding) {
      var needle = typeof value === 'number' ? [value & 0xff] : typeof value === 'string' ? encode(value, encoding) : value;
      var from = byteOffset === undefined ? this.length - needle.length : Math.min(byteOffset < 0 ? this.length + byteOffset : byteOffset, this.length - needle.length);
      outer: for (var i = from; i >= 0; i--) {
        for (var j = 0; j < needle.length; j++) if (this[i + j] !== needle[j]) continue outer;
        return i;
      }
      return -1;
    }
    includes(value, byteOffset, encoding) { return this.indexOf(value, byteOffset, encoding) !== -1; }
    toLocaleString(encoding, start, end) { return this.toString(encoding, start, end); }
    swap16() { for (var i = 0; i + 1 < this.length; i += 2) { var a = this[i]; this[i] = this[i + 1]; this[i + 1] = a; } return this; }
    _view() { return new DataView(this.buffer, this.byteOffset, this.byteLength); }
    _check(offset, size) {
      var at = offset === undefined ? 0 : offset;
      if (typeof at !== 'number' || at % 1 !== 0) throw sandbox.typeError('ERR_INVALID_ARG_TYPE', 'The "offset" argument must be of type number. Received ' + sandbox.describeType(at));
      if (at < 0 || at + size > this.length) throw sandbox.rangeError('ERR_OUT_OF_RANGE', 'The value of "offset" is out of range. It must be >= 0 and <= ' + (this.length - size) + '. Received ' + at);
      return at;
    }
    readUIntBE(offset, width) { var v = 0; for (var i = 0; i < width; i++) v = v * 256 + this[this._check(offset, width) + i]; return v; }
    readUIntLE(offset, width) { var v = 0; for (var i = width - 1; i >= 0; i--) v = v * 256 + this[this._check(offset, width) + i]; return v; }
    readIntBE(offset, width) { var v = this.readUIntBE(offset, width); return v >= Math.pow(2, 8 * width - 1) ? v - Math.pow(2, 8 * width) : v; }
    readIntLE(offset, width) { var v = this.readUIntLE(offset, width); return v >= Math.pow(2, 8 * width - 1) ? v - Math.pow(2, 8 * width) : v; }
    writeUIntBE(value, offset, width) { var at = this._check(offset, width); for (var i = width - 1; i >= 0; i--) { this[at + i] = value & 0xff; value = Math.floor(value / 256); } return at + width; }
    writeUIntLE(value, offset, width) { var at = this._check(offset, width); for (var i = 0; i < width; i++) { this[at + i] = value & 0xff; value = Math.floor(value / 256); } return at + width; }
    writeIntBE(value, offset, width) { return this.writeUIntBE(value < 0 ? value + Math.pow(2, 8 * width) : value, offset, width); }
    writeIntLE(value, offset, width) { return this.writeUIntLE(value < 0 ? value + Math.pow(2, 8 * width) : value, offset, width); }
  }

  // The fixed-size reads and writes, through a DataView: [name, size, DataView method, little-endian].
  [
    ['UInt8', 1, 'Uint8', false], ['Int8', 1, 'Int8', false],
    ['UInt16LE', 2, 'Uint16', true], ['UInt16BE', 2, 'Uint16', false], ['Int16LE', 2, 'Int16', true], ['Int16BE', 2, 'Int16', false],
    ['UInt32LE', 4, 'Uint32', true], ['UInt32BE', 4, 'Uint32', false], ['Int32LE', 4, 'Int32', true], ['Int32BE', 4, 'Int32', false],
    ['FloatLE', 4, 'Float32', true], ['FloatBE', 4, 'Float32', false], ['DoubleLE', 8, 'Float64', true], ['DoubleBE', 8, 'Float64', false],
    ['BigUInt64LE', 8, 'BigUint64', true], ['BigUInt64BE', 8, 'BigUint64', false], ['BigInt64LE', 8, 'BigInt64', true], ['BigInt64BE', 8, 'BigInt64', false],
  ].forEach(function (spec) {
    var name = spec[0], size = spec[1], method = spec[2], little = spec[3];
    var read = function (offset) { return this._view()['get' + method](this._check(offset, size), little); };
    var write = function (value, offset) { var at = this._check(offset, size); this._view()['set' + method](at, value, little); return at + size; };
    Buffer.prototype['read' + name] = read;
    Buffer.prototype['write' + name] = write;
    if (name.indexOf('UInt') >= 0) {
      Buffer.prototype['read' + name.replace('UInt', 'Uint')] = read;
      Buffer.prototype['write' + name.replace('UInt', 'Uint')] = write;
    }
  });
  Buffer.poolSize = 8192;

  function Blob() { throw sandbox.notInSandbox('Blob', 'the sandbox\'s node:buffer has Buffer only'); }

  return {
    Buffer: Buffer,
    Blob: Blob,
    File: Blob,
    constants: { MAX_LENGTH: 4294967296, MAX_STRING_LENGTH: 536870888 },
    kMaxLength: 4294967296,
    INSPECT_MAX_BYTES: 50,
    atob: atob,
    btoa: function (text) { return sandbox.toBase64(encode(String(text), 'latin1'), false); },
    isUtf8: function (bytes) { try { new sandbox.TextDecoder('utf-8', { fatal: true }).decode(bytes); return true; } catch (error) { return false; } },
    transcode: sandbox.unavailable('buffer.transcode', 'the sandbox converts between encodings with Buffer.from and toString only'),
  };
}`;
