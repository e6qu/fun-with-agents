// node:crypto in the test runner (18.3 step 5): the MD5, SHA-1 and SHA-256
// hashes and their HMACs, and random bytes and UUIDs. The random numbers come
// from the run's seed, as every program's in the sandbox do (section 10), so
// they repeat from run to run and are not for secrets. Ciphers, keys,
// signatures and the other hashes are not there.

/** A built-in module of the runner: `function (require, sandbox)` returning its exports. */
export const NODE_CRYPTO: string = String.raw`function (require, sandbox) {
  var Buffer = require('buffer').Buffer;
  var NO_CIPHERS = 'the sandbox\'s node:crypto has the md5, sha1 and sha256 hashes, their HMACs and random bytes only';

  function rotl(x, n) { return (x << n) | (x >>> (32 - n)); }

  function md5(bytes) {
    var K = [];
    for (var i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) | 0;
    var S = [7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21];
    var padded = pad(bytes, true);
    var a0 = 0x67452301, b0 = 0xefcdab89 | 0, c0 = 0x98badcfe | 0, d0 = 0x10325476;
    for (var block = 0; block < padded.length; block += 64) {
      var M = [];
      for (var w = 0; w < 16; w++) M[w] = padded[block + w * 4] | (padded[block + w * 4 + 1] << 8) | (padded[block + w * 4 + 2] << 16) | (padded[block + w * 4 + 3] << 24);
      var A = a0, B = b0, C = c0, D = d0;
      for (var j = 0; j < 64; j++) {
        var F, g;
        if (j < 16) { F = (B & C) | (~B & D); g = j; }
        else if (j < 32) { F = (D & B) | (~D & C); g = (5 * j + 1) % 16; }
        else if (j < 48) { F = B ^ C ^ D; g = (3 * j + 5) % 16; }
        else { F = C ^ (B | ~D); g = (7 * j) % 16; }
        F = (F + A + K[j] + M[g]) | 0;
        A = D; D = C; C = B;
        B = (B + rotl(F, S[j])) | 0;
      }
      a0 = (a0 + A) | 0; b0 = (b0 + B) | 0; c0 = (c0 + C) | 0; d0 = (d0 + D) | 0;
    }
    var out = new Uint8Array(16);
    [a0, b0, c0, d0].forEach(function (word, index) { for (var k = 0; k < 4; k++) out[index * 4 + k] = (word >>> (8 * k)) & 0xff; });
    return out;
  }

  function sha1(bytes) {
    var padded = pad(bytes, false);
    var h = [0x67452301, 0xefcdab89 | 0, 0x98badcfe | 0, 0x10325476, 0xc3d2e1f0 | 0];
    for (var block = 0; block < padded.length; block += 64) {
      var W = [];
      for (var t = 0; t < 16; t++) W[t] = (padded[block + t * 4] << 24) | (padded[block + t * 4 + 1] << 16) | (padded[block + t * 4 + 2] << 8) | padded[block + t * 4 + 3];
      for (t = 16; t < 80; t++) W[t] = rotl(W[t - 3] ^ W[t - 8] ^ W[t - 14] ^ W[t - 16], 1);
      var a = h[0], b = h[1], c = h[2], d = h[3], e = h[4];
      for (t = 0; t < 80; t++) {
        var f, k;
        if (t < 20) { f = (b & c) | (~b & d); k = 0x5a827999; }
        else if (t < 40) { f = b ^ c ^ d; k = 0x6ed9eba1; }
        else if (t < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8f1bbcdc | 0; }
        else { f = b ^ c ^ d; k = 0xca62c1d6 | 0; }
        var temp = (rotl(a, 5) + f + e + k + W[t]) | 0;
        e = d; d = c; c = rotl(b, 30); b = a; a = temp;
      }
      h[0] = (h[0] + a) | 0; h[1] = (h[1] + b) | 0; h[2] = (h[2] + c) | 0; h[3] = (h[3] + d) | 0; h[4] = (h[4] + e) | 0;
    }
    return bigEndian(h);
  }

  var K256 = [0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2];
  function sha256(bytes) {
    var padded = pad(bytes, false);
    var h = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19].map(function (x) { return x | 0; });
    var rotr = function (x, n) { return (x >>> n) | (x << (32 - n)); };
    for (var block = 0; block < padded.length; block += 64) {
      var W = [];
      for (var t = 0; t < 16; t++) W[t] = (padded[block + t * 4] << 24) | (padded[block + t * 4 + 1] << 16) | (padded[block + t * 4 + 2] << 8) | padded[block + t * 4 + 3];
      for (t = 16; t < 64; t++) {
        var s0 = rotr(W[t - 15], 7) ^ rotr(W[t - 15], 18) ^ (W[t - 15] >>> 3);
        var s1 = rotr(W[t - 2], 17) ^ rotr(W[t - 2], 19) ^ (W[t - 2] >>> 10);
        W[t] = (W[t - 16] + s0 + W[t - 7] + s1) | 0;
      }
      var a = h[0], b = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], hh = h[7];
      for (t = 0; t < 64; t++) {
        var S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
        var ch = (e & f) ^ (~e & g);
        var temp1 = (hh + S1 + ch + (K256[t] | 0) + W[t]) | 0;
        var S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
        var maj = (a & b) ^ (a & c) ^ (b & c);
        var temp2 = (S0 + maj) | 0;
        hh = g; g = f; f = e; e = (d + temp1) | 0; d = c; c = b; b = a; a = (temp1 + temp2) | 0;
      }
      h = [h[0] + a, h[1] + b, h[2] + c, h[3] + d, h[4] + e, h[5] + f, h[6] + g, h[7] + hh].map(function (x) { return x | 0; });
    }
    return bigEndian(h);
  }

  function pad(bytes, little) {
    var length = bytes.length;
    var total = Math.ceil((length + 9) / 64) * 64;
    var out = new Uint8Array(total);
    out.set(bytes);
    out[length] = 0x80;
    var bits = length * 8;
    for (var i = 0; i < 8; i++) {
      var byte = Math.floor(bits / Math.pow(2, 8 * i)) & 0xff;
      if (little) out[total - 8 + i] = byte;
      else out[total - 1 - i] = byte;
    }
    return out;
  }
  function bigEndian(words) {
    var out = new Uint8Array(words.length * 4);
    words.forEach(function (word, index) { for (var k = 0; k < 4; k++) out[index * 4 + k] = (word >>> (24 - 8 * k)) & 0xff; });
    return out;
  }

  var HASHES = { md5: [md5, 64], sha1: [sha1, 64], sha256: [sha256, 64] };
  function hashOf(algorithm) {
    var name = String(algorithm).toLowerCase().replace('-', '');
    if (!Object.prototype.hasOwnProperty.call(HASHES, name)) throw sandbox.notInSandbox('the hash "' + algorithm + '"', NO_CIPHERS);
    return HASHES[name];
  }
  function bytesOf(data, encoding) {
    if (typeof data === 'string') return Buffer.from(data, encoding);
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    throw sandbox.typeError('ERR_INVALID_ARG_TYPE', 'The "data" argument must be of type string or an instance of Buffer, TypedArray, or DataView. Received ' + sandbox.describeType(data));
  }
  function output(bytes, encoding) {
    var buffer = Buffer.from(bytes);
    return encoding === undefined || encoding === 'buffer' ? buffer : buffer.toString(encoding);
  }

  function Hash(algorithm, parts) {
    this._algorithm = algorithm;
    this._hash = hashOf(algorithm);
    this._parts = parts || [];
    this._done = false;
  }
  Hash.prototype.update = function (data, encoding) {
    if (this._done) throw sandbox.coded(Error, 'ERR_CRYPTO_HASH_FINALIZED', 'Digest already called');
    this._parts.push(Buffer.from(bytesOf(data, encoding)));
    return this;
  };
  Hash.prototype.digest = function (encoding) {
    if (this._done) throw sandbox.coded(Error, 'ERR_CRYPTO_HASH_FINALIZED', 'Digest already called');
    this._done = true;
    return output(this._hash[0](Buffer.concat(this._parts)), encoding);
  };
  Hash.prototype.copy = function () { return new Hash(this._algorithm, this._parts.slice()); };

  function Hmac(algorithm, key) {
    var hash = hashOf(algorithm);
    var keyBytes = bytesOf(typeof key === 'object' && key !== null && key.export ? key.export() : key);
    if (keyBytes.length > hash[1]) keyBytes = hash[0](keyBytes);
    var block = new Uint8Array(hash[1]);
    block.set(keyBytes);
    this._hash = hash;
    this._inner = block.map(function (b) { return b ^ 0x36; });
    this._outer = block.map(function (b) { return b ^ 0x5c; });
    this._parts = [Buffer.from(this._inner)];
    this._done = false;
  }
  Hmac.prototype.update = Hash.prototype.update;
  Hmac.prototype.digest = function (encoding) {
    if (this._done) throw sandbox.coded(Error, 'ERR_CRYPTO_HASH_FINALIZED', 'Digest already called');
    this._done = true;
    var inner = this._hash[0](Buffer.concat(this._parts));
    return output(this._hash[0](Buffer.concat([Buffer.from(this._outer), Buffer.from(inner)])), encoding);
  };

  function getRandomValues(array) {
    if (!ArrayBuffer.isView(array) || array instanceof Float32Array || array instanceof Float64Array || array instanceof DataView) throw sandbox.typeError('ERR_INVALID_ARG_TYPE', 'The "typedArray" argument must be an integer-typed array. Received ' + sandbox.describeType(array));
    if (array.byteLength > 65536) throw sandbox.coded(Error, 'QuotaExceededError', 'The ArrayBufferView\'s byte length (' + array.byteLength + ') exceeds the number of bytes of entropy available via this API (65536)');
    fill(new Uint8Array(array.buffer, array.byteOffset, array.byteLength));
    return array;
  }
  function fill(bytes) {
    for (var i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  // Unlike getRandomValues, Node's randomBytes has no 64 KiB limit.
  function randomBytes(size, callback) {
    var out = Buffer.alloc(size);
    fill(out);
    if (typeof callback === 'function') { Promise.resolve().then(function () { callback(null, out); }); return undefined; }
    return out;
  }
  function randomUUID() {
    var bytes = randomBytes(16);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    var hex = bytes.toString('hex');
    return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) + '-' + hex.slice(16, 20) + '-' + hex.slice(20);
  }
  function randomInt(min, max, callback) {
    if (max === undefined || typeof max === 'function') { callback = max; max = min; min = 0; }
    var value = min + Math.floor(Math.random() * (max - min));
    if (typeof callback === 'function') { Promise.resolve().then(function () { callback(null, value); }); return undefined; }
    return value;
  }
  var subtle = new Proxy({}, { get: function (target, name) { return typeof name === 'string' ? sandbox.unavailable('crypto.subtle.' + name, NO_CIPHERS) : undefined; } });
  var webcrypto = { getRandomValues: getRandomValues, randomUUID: randomUUID, subtle: subtle };
  sandbox.webcrypto = webcrypto;

  var crypto = {
    createHash: function (algorithm) { return new Hash(algorithm); },
    hash: function (algorithm, data, encoding) { return new Hash(algorithm).update(data).digest(encoding === undefined ? 'hex' : encoding); },
    createHmac: function (algorithm, key) { return new Hmac(algorithm, key); },
    getHashes: function () { return Object.keys(HASHES); },
    getRandomValues: getRandomValues,
    randomBytes: randomBytes,
    pseudoRandomBytes: randomBytes,
    randomFillSync: function (buffer) { return getRandomValues(buffer); },
    randomFill: function (buffer, callback) { getRandomValues(buffer); Promise.resolve().then(function () { callback(null, buffer); }); },
    randomUUID: randomUUID,
    randomInt: randomInt,
    timingSafeEqual: function (a, b) {
      if (a.byteLength !== b.byteLength) throw sandbox.rangeError('ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH', 'Input buffers must have the same byte length');
      var x = bytesOf(a), y = bytesOf(b), diff = 0;
      for (var i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
      return diff === 0;
    },
    webcrypto: webcrypto,
    subtle: subtle,
    constants: {},
  };
  ['createCipheriv', 'createDecipheriv', 'createSign', 'createVerify', 'sign', 'verify', 'generateKeyPair', 'generateKeyPairSync', 'generateKey', 'generateKeySync', 'createPublicKey', 'createPrivateKey', 'createSecretKey', 'publicEncrypt', 'privateDecrypt', 'privateEncrypt', 'publicDecrypt', 'pbkdf2', 'pbkdf2Sync', 'scrypt', 'scryptSync', 'hkdf', 'hkdfSync', 'createDiffieHellman', 'createECDH', 'getCiphers', 'getCurves', 'generatePrime', 'generatePrimeSync', 'checkPrime', 'checkPrimeSync', 'createDiffieHellmanGroup', 'diffieHellman', 'X509Certificate', 'KeyObject', 'Certificate'].forEach(function (name) {
    crypto[name] = sandbox.unavailable('crypto.' + name, NO_CIPHERS);
  });
  return crypto;
}`;
