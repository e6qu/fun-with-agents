import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SecretAttachment } from '@fwa/core';
import {
  attachSecret,
  environmentSecrets,
  findSecretInRequest,
  forwardableHeaders,
  malformedHeader,
  secretPatterns,
  selectBinding,
} from '../src/index.ts';
import {
  ALL_SECRETS,
  CODER,
  GITHUB,
  GITHUB_TOKEN,
  githubBinding,
  header,
  host,
  MODEL,
  MODEL_KEY,
  modelBinding,
  request,
  REVIEWER,
  secretId,
  text,
  url,
} from './support.ts';

const bearer: SecretAttachment = { kind: 'Header', header: 'Authorization', prefix: 'Bearer ' };
const base64 = (value: string): string => Buffer.from(value).toString('base64');
const base64url = (value: string): string => Buffer.from(value).toString('base64url');

test('a binding is selected by destination host and role', () => {
  const bindings = [githubBinding, modelBinding];
  assert.deepEqual(selectBinding(bindings, CODER, 'GET', url('https://api.github.com/repos/acme/app')), { kind: 'Some', value: githubBinding });
  assert.deepEqual(selectBinding(bindings, CODER, 'POST', url('https://api.model.example/v1/messages')), { kind: 'Some', value: modelBinding });
  assert.deepEqual(selectBinding(bindings, CODER, 'GET', url('https://uploads.github.com/')), { kind: 'None' });
  assert.deepEqual(selectBinding(bindings, REVIEWER, 'GET', url('https://api.github.com/')), { kind: 'None' });
  assert.deepEqual(selectBinding([], CODER, 'GET', url('https://api.github.com/')), { kind: 'None' });
});

test('attaching a header secret replaces whatever the caller put there, in any case', () => {
  const headers = attachSecret(
    [
      { name: 'accept', value: 'application/json' },
      { name: 'AUTHORIZATION', value: 'Bearer placeholder' },
      { name: 'authorization', value: 'Bearer another' },
    ],
    bearer,
    'real-secret',
  );
  assert.deepEqual(headers, [
    { name: 'accept', value: 'application/json' },
    { name: 'Authorization', value: 'Bearer real-secret' },
  ]);
});

test('attaching to a custom header leaves other credentials alone', () => {
  const headers = attachSecret(
    [
      { name: 'X-Api-Key', value: 'placeholder' },
      { name: 'authorization', value: 'Bearer mine' },
    ],
    { kind: 'Header', header: 'x-api-key', prefix: '' },
    'real-secret',
  );
  assert.deepEqual(headers, [
    { name: 'authorization', value: 'Bearer mine' },
    { name: 'x-api-key', value: 'real-secret' },
  ]);
});

test('basic authentication builds the Authorization header and replaces the caller\'s', () => {
  const headers = attachSecret([{ name: 'authorization', value: 'Basic cGxhY2Vob2xkZXI=' }], { kind: 'Basic', username: 'x-access-token' }, 's3cr3t pass');
  assert.deepEqual(headers, [{ name: 'Authorization', value: `Basic ${base64('x-access-token:s3cr3t pass')}` }]);
});

test('headers that belong to the connection are never forwarded', () => {
  const forwarded = forwardableHeaders([
    { name: 'Host', value: 'evil.example' },
    { name: 'content-length', value: '3' },
    { name: 'Transfer-Encoding', value: 'chunked' },
    { name: 'connection', value: 'keep-alive' },
    { name: 'accept-encoding', value: 'compress' },
    { name: 'proxy-authorization', value: 'Basic eDp5' },
    { name: 'accept', value: '*/*' },
    { name: 'content-type', value: 'text/plain' },
  ]);
  assert.deepEqual(forwarded, [
    { name: 'accept', value: '*/*' },
    { name: 'content-type', value: 'text/plain' },
  ]);
});

test('a header that could break out of its line is found', () => {
  assert.deepEqual(malformedHeader([{ name: 'a', value: 'b' }]), { kind: 'None' });
  assert.deepEqual(malformedHeader([{ name: 'a', value: 'b' }, { name: 'x', value: 'y\r\nInjected: 1' }]), { kind: 'Some', value: 1 });
  assert.deepEqual(malformedHeader([{ name: 'bad name', value: 'b' }]), { kind: 'Some', value: 0 });
  assert.deepEqual(malformedHeader([{ name: '', value: 'b' }]), { kind: 'Some', value: 0 });
  assert.deepEqual(malformedHeader([{ name: 'a', value: 'snow☃' }]), { kind: 'Some', value: 0 });
});

function found(method: 'GET' | 'POST', urlText: string, options: { headers?: { name: string; value: string }[]; body?: string } = {}): string {
  const result = findSecretInRequest(request(method, urlText, options), ALL_SECRETS);
  return result.kind === 'Some' ? result.value : 'none';
}

test('a clean request holds no secret', () => {
  assert.equal(found('POST', 'https://uploads.example.com/a?b=c', { headers: [{ name: 'authorization', value: 'Bearer placeholder' }], body: 'hello' }), 'none');
  assert.equal(found('GET', 'https://uploads.example.com/'), 'none');
});

test('a secret is found in the URL path and query, percent-encoded however the caller liked', () => {
  const strict = encodeURIComponent(GITHUB_TOKEN);
  const lower = strict.replace(/%[0-9A-F]{2}/g, (escape) => escape.toLowerCase());
  const everything = [...GITHUB_TOKEN].map((character) => `%${character.charCodeAt(0).toString(16)}`).join('');
  const mixed = [...GITHUB_TOKEN].map((character, index) => (index % 3 === 0 ? `%${character.charCodeAt(0).toString(16)}` : encodeURIComponent(character))).join('');
  for (const encoded of [strict, lower, everything, mixed]) {
    assert.equal(found('GET', `https://uploads.example.com/files?key=${encoded}`), 'github-token', encoded);
  }
  assert.equal(found('GET', `https://uploads.example.com/${MODEL_KEY}/x`), 'model-key');
  assert.equal(found('GET', `https://uploads.example.com/x?k=${MODEL_KEY}`), 'model-key');
});

test('a secret is found in a header value and in a header name', () => {
  assert.equal(found('GET', 'https://uploads.example.com/', { headers: [{ name: 'x-debug', value: `key is ${MODEL_KEY}.` }] }), 'model-key');
  assert.equal(found('GET', 'https://uploads.example.com/', { headers: [{ name: MODEL_KEY, value: '1' }] }), 'model-key');
});

test('a secret is found in the body', () => {
  assert.equal(found('POST', 'https://uploads.example.com/', { body: JSON.stringify({ note: `x${GITHUB_TOKEN}y` }) }), 'github-token');
  assert.equal(found('POST', 'https://uploads.example.com/', { body: `key=${encodeURIComponent(GITHUB_TOKEN)}&a=1` }), 'github-token');
});

test('a secret is found in base64 and base64url, alone and inside other encoded data, at every alignment', () => {
  for (const secret of [GITHUB_TOKEN, MODEL_KEY, `${MODEL_KEY}1`, `${MODEL_KEY}12`, 'short-pw']) {
    const secrets = [{ id: secretId('s'), value: secret }];
    for (const prefix of ['', 'u', 'us', 'user:', 'longer prefix ']) {
      for (const suffix of ['', '!', '!!', ' and then some']) {
        for (const encode of [base64, base64url]) {
          const encoded = encode(`${prefix}${secret}${suffix}`);
          const inBody = findSecretInRequest(request('POST', 'https://uploads.example.com/', { body: `{"data":"${encoded}"}` }), secrets);
          assert.deepEqual(inBody, { kind: 'Some', value: 's' }, `${secret} / ${prefix} / ${suffix}`);
        }
      }
    }
  }
  assert.equal(found('GET', 'https://uploads.example.com/', { headers: [{ name: 'authorization', value: `Basic ${base64(`user:${GITHUB_TOKEN}`)}` }] }), 'github-token');
  assert.equal(found('GET', `https://uploads.example.com/?d=${encodeURIComponent(base64(GITHUB_TOKEN))}`), 'github-token');
  assert.equal(found('GET', `https://uploads.example.com/${base64url(`k=${MODEL_KEY}`)}`), 'model-key');
});

test('text that merely resembles a secret is not a match', () => {
  assert.equal(found('POST', 'https://uploads.example.com/', { body: MODEL_KEY.slice(0, -1) }), 'none');
  assert.equal(found('POST', 'https://uploads.example.com/', { body: base64('nothing secret in here at all, really') }), 'none');
});

test('an empty secret value has no patterns and a short one only its literal form', () => {
  assert.deepEqual(secretPatterns({ id: GITHUB, value: '' }), []);
  assert.deepEqual(secretPatterns({ id: GITHUB, value: 'abc' }).map((pattern) => text(pattern.bytes)), ['abc']);
});

test('environment secrets read the named variable and nothing else', async () => {
  const env = { GH_TOKEN: GITHUB_TOKEN, EMPTY: '', UNRELATED: 'x' };
  const secrets = environmentSecrets(
    [
      { id: GITHUB, variable: 'GH_TOKEN' },
      { id: MODEL, variable: 'MODEL_KEY' },
      { id: secretId('empty'), variable: 'EMPTY' },
    ],
    env,
  );
  assert.deepEqual(await secrets.read(GITHUB), { ok: true, value: GITHUB_TOKEN });
  assert.deepEqual(await secrets.read(MODEL), { ok: false, error: { kind: 'SecretMissing', id: 'model-key' } });
  assert.deepEqual(await secrets.read(secretId('empty')), { ok: false, error: { kind: 'SecretMissing', id: 'empty' } });
  assert.deepEqual(await secrets.read(secretId('UNRELATED')), { ok: false, error: { kind: 'SecretMissing', id: 'UNRELATED' } });
});

test('a secret attached with fixed headers writes all of them, replacing what the caller put under any of their names', () => {
  const headers = attachSecret(
    [
      { name: 'accept', value: 'application/json' },
      { name: 'authorization', value: 'Bearer placeholder' },
      { name: 'Anthropic-Workspace-Id', value: 'chosen-by-the-caller' },
    ],
    { kind: 'HeaderAndFixed', header: 'authorization', prefix: 'Bearer ', fixed: [{ name: 'anthropic-workspace-id', value: 'wrkspc_01example' }] },
    'real-secret',
  );
  assert.deepEqual(headers, [
    { name: 'accept', value: 'application/json' },
    { name: 'authorization', value: 'Bearer real-secret' },
    { name: 'anthropic-workspace-id', value: 'wrkspc_01example' },
  ]);
});
