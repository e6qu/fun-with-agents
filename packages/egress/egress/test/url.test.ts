import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatHttpsUrl, normalisePath, parseHttpsUrl } from '../src/index.ts';

function parsed(text: string): { host: string; path: string; query: string } {
  const result = parseHttpsUrl(text);
  assert.ok(result.ok, `${text} should parse: ${JSON.stringify(result)}`);
  return { host: result.value.host, path: result.value.path, query: result.value.query };
}

function denied(text: string): string {
  const result = parseHttpsUrl(text);
  assert.ok(!result.ok, `${text} should be refused`);
  return result.error.kind;
}

test('an https URL parses into host, path and query', () => {
  assert.deepEqual(parsed('https://api.github.com/repos/acme/app?per_page=5&q=a%20b'), {
    host: 'api.github.com',
    path: '/repos/acme/app',
    query: 'per_page=5&q=a%20b',
  });
  assert.deepEqual(parsed('https://example.com'), { host: 'example.com', path: '/', query: '' });
  assert.deepEqual(parsed('https://example.com?x=1'), { host: 'example.com', path: '/', query: 'x=1' });
});

test('the scheme and host are case-insensitive and the host is lower-cased', () => {
  assert.deepEqual(parsed('HTTPS://API.GitHub.com/Repos'), { host: 'api.github.com', path: '/Repos', query: '' });
});

test('port 443 is accepted and removed; the fragment is dropped', () => {
  assert.deepEqual(parsed('https://example.com:443/a#section?not-a-query'), { host: 'example.com', path: '/a', query: '' });
  assert.deepEqual(parsed('https://example.com/a?b=c#d'), { host: 'example.com', path: '/a', query: 'b=c' });
});

test('anything but https is NotHttps', () => {
  for (const text of ['http://example.com/', 'HTTP://example.com/', 'ftp://example.com/x', 'ws://example.com/', 'file:///etc/passwd', 'javascript:alert(1)']) {
    assert.equal(denied(text), 'NotHttps', text);
  }
});

test('IP literals are refused in every spelling', () => {
  const literals = [
    'https://127.0.0.1/',
    'https://127.0.0.1:443/',
    'https://[::1]/',
    'https://[::ffff:127.0.0.1]/',
    'https://[fe80::1%25eth0]/',
    'https://2130706433/',
    'https://0x7f000001/',
    'https://0x7f.1/',
    'https://0177.0.0.1/',
    'https://127.1/',
    'https://10.0.0.1./',
    'https://example.0x10/',
    'https://1.2.3.4.5/',
  ];
  for (const text of literals) assert.equal(denied(text), 'MalformedUrl', text);
});

test('userinfo, other ports and odd authorities are refused', () => {
  const urls = [
    'https://user@example.com/',
    'https://user:pass@example.com/',
    'https://example.com:8443/',
    'https://example.com:80/',
    'https://example.com:/',
    'https://example.com:0443/',
    'https:///path',
    'https://',
    'https:/example.com/',
    'https:example.com',
    'https://localhost/',
    'https://example.com./',
    'https://exa_mple.com/',
    'https://ex%61mple.com/',
    'https://*.example.com/',
    'https://münchen.example/',
  ];
  for (const text of urls) assert.equal(denied(text), 'MalformedUrl', text);
});

test('text that is not a URL is refused', () => {
  for (const text of ['', 'example.com/path', '//example.com/path', '/just/a/path', ' https://example.com/', 'https://example.com/ ']) {
    assert.equal(denied(text), 'MalformedUrl', JSON.stringify(text));
  }
});

test('whitespace, control characters and backslashes are refused, never repaired', () => {
  const urls = [
    'https://example.com/a b',
    'https://example.com/a\tb',
    'https://example.com/a\nb',
    'https://example.com\\@evil.example/',
    'https://example.com/a\\..\\b',
    'https://example.com/é',
    'https://example.com/a?b=\u0000',
  ];
  for (const text of urls) assert.equal(denied(text), 'MalformedUrl', JSON.stringify(text));
});

test('dot segments are resolved', () => {
  assert.equal(parsed('https://example.com/a/./b/../c').path, '/a/c');
  assert.equal(parsed('https://example.com/a/b/..').path, '/a/');
  assert.equal(parsed('https://example.com/a/b/.').path, '/a/b/');
  assert.equal(parsed('https://example.com/a/..').path, '/');
  assert.equal(parsed('https://example.com/a/b/').path, '/a/b/');
});

test('encoded dots are decoded before dot segments are resolved', () => {
  assert.equal(parsed('https://example.com/public/%2e%2e/admin').path, '/admin');
  assert.equal(parsed('https://example.com/public/%2E%2E/admin').path, '/admin');
  assert.equal(parsed('https://example.com/public/.%2e/admin').path, '/admin');
  assert.equal(parsed('https://example.com/public/%2e/admin').path, '/public/admin');
});

test('unreserved characters are decoded and other escapes are kept in upper case', () => {
  assert.equal(parsed('https://example.com/%7Euser/%41%62c/a%20b/%c3%a9').path, '/~user/Abc/a%20b/%C3%A9');
  // A double-encoded dot stays an escape: it is not a dot segment to this proxy or to a server that decodes once.
  assert.equal(parsed('https://example.com/a/%252e%252e/b').path, '/a/%252e%252e/b');
});

test('what servers read differently is refused', () => {
  const urls = [
    'https://example.com/a%2fb',
    'https://example.com/a/..%2F..%2Fadmin',
    'https://example.com/a%5c..%5cb',
    'https://example.com/a%00b',
    'https://example.com/a%0d%0ab',
    'https://example.com/a//b',
    'https://example.com//a',
    'https://example.com/public/..;/admin',
    'https://example.com/public/.;x=1/admin',
    'https://example.com/public/%2e%2e;/admin',
    'https://api.github.com/repos/acme/app/..%3B/..%3b/other',
    'https://example.com/public/.%3Bx/admin',
    'https://example.com/..',
    'https://example.com/a/../../b',
    'https://example.com/%2e%2e/b',
    'https://example.com/a%zzb',
    'https://example.com/a%2',
    'https://example.com/a%',
    'https://example.com/a{b}',
    'https://example.com/a|b',
    'https://example.com/a"b',
    'https://example.com/a<b>',
  ];
  for (const text of urls) assert.equal(denied(text), 'MalformedUrl', text);
  // Parameters, encoded or not, on a segment that is not a dot segment are kept as they are.
  assert.equal(parsed('https://example.com/a;v=1/b%3bc/..x;y').path, '/a;v=1/b%3Bc/..x;y');
});

test('the query is kept verbatim', () => {
  assert.equal(parsed('https://example.com/a?x=%2e%2e/../y&z=[1]&w=a+b').query, 'x=%2e%2e/../y&z=[1]&w=a+b');
  assert.equal(parsed('https://example.com/a?b?c').query, 'b?c');
});

test('formatting gives the normal form, and parsing it again changes nothing', () => {
  const texts = [
    'https://API.example.com:443/a/./b/../%7Ec/?q=1#frag',
    'https://example.com',
    'https://example.com/a%20b/%c3%a9?x=%2f',
    'https://example.com/a/b/..',
  ];
  for (const text of texts) {
    const first = parseHttpsUrl(text);
    assert.ok(first.ok);
    const formatted = formatHttpsUrl(first.value);
    const second = parseHttpsUrl(formatted);
    assert.ok(second.ok);
    assert.deepEqual(second.value, first.value);
    assert.equal(formatHttpsUrl(second.value), formatted);
  }
  assert.equal(formatHttpsUrl({ ...parsedUrl('https://API.example.com:443/a/./b/../%7Ec/?q=1#frag') }), 'https://api.example.com/a/~c/?q=1');
});

function parsedUrl(text: string) {
  const result = parseHttpsUrl(text);
  assert.ok(result.ok);
  return result.value;
}

test('a malformed URL is reported with what was wrong, not with a repaired URL', () => {
  const result = parseHttpsUrl('https://example.com/a%2fb');
  assert.ok(!result.ok);
  assert.deepEqual(result.error, { kind: 'MalformedUrl', url: 'https://example.com/a%2fb', detail: 'the path contains an encoded slash' });
});

test('normalisePath is idempotent and rejects relative paths', () => {
  for (const path of ['/', '/a', '/a/', '/a%20b/%C3%A9', '/~x/y;z=1', '/a:b@c/$&+,=']) {
    assert.deepEqual(normalisePath(path), { ok: true, value: path });
  }
  assert.equal(normalisePath('a/b').ok, false);
  assert.equal(normalisePath('').ok, false);
});
