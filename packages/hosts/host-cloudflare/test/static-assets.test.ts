// The pieces of the web client on Cloudflare that need no runtime (21.4): the
// `_headers` file the build writes and the local stand-in reads, and the
// session a page's address names.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { headersFileText, headersFor, parseHeadersFile } from '../src/assets/headers-file.ts';
import { sessionOfPage } from '../src/agent/session-address.ts';
import { WEB_CLIENT_HEADERS } from '../src/bundle/web-client.ts';

test('the _headers file the build writes reads back as the rules it was written from', () => {
  const text = headersFileText(WEB_CLIENT_HEADERS);
  assert.equal(text, '/ui/*\n  cache-control: public, max-age=31536000, immutable\n  x-content-type-options: nosniff\n');
  assert.deepEqual(parseHeadersFile(text), WEB_CLIENT_HEADERS.map((rule) => ({ pattern: rule.pattern, headers: rule.headers.map(([name, value]) => [name, value]) })));
});

test('a rule adds its headers to the paths its pattern matches: * any characters, :name one segment, the rest as written', () => {
  const rules = parseHeadersFile('# kept\n/ui/*\n  a: 1\n\n/files/:name.txt\n  b: 2\n/exact.js\n  c: 3\n');
  assert.deepEqual(headersFor(rules, '/ui/main-AB.js'), [['a', '1']]);
  assert.deepEqual(headersFor(rules, '/ui/deep/er.css'), [['a', '1']]);
  assert.deepEqual(headersFor(rules, '/files/x.txt'), [['b', '2']]);
  assert.deepEqual(headersFor(rules, '/files/a/x.txt'), []);
  assert.deepEqual(headersFor(rules, '/exact.js'), [['c', '3']]);
  assert.deepEqual(headersFor(rules, '/exactXjs'), [], 'a dot is a dot');
  assert.deepEqual(headersFor(rules, '/elsewhere'), []);
});

test('a _headers line that is not a path pattern or a header of one is an error, not a line passed over', () => {
  assert.throws(() => parseHeadersFile('  a: 1\n'), /line 1: a: 1 is not a header of a path pattern/);
  assert.throws(() => parseHeadersFile('/ui/*\n  not a header\n'), /line 2/);
  assert.throws(() => parseHeadersFile('https://example.com/*\n  a: 1\n'), /line 1: .* is not a path pattern/);
});

test('a page names its session only at the session\'s address with the last slash, in the names the Worker routes', () => {
  assert.equal(sessionOfPage('/sessions/web/'), 'web');
  assert.equal(sessionOfPage('/sessions/a.b_c-1/'), 'a.b_c-1');
  assert.equal(sessionOfPage('/sessions/web'), undefined);
  assert.equal(sessionOfPage('/sessions/web/connect'), undefined);
  assert.equal(sessionOfPage('/sessions/.hidden/'), undefined);
  assert.equal(sessionOfPage(`/sessions/${'a'.repeat(129)}/`), undefined);
  assert.equal(sessionOfPage('/'), undefined);
});
