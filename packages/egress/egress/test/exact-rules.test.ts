// Rules that name one path (24.2, E2), and the redactor for text that is about
// to leave (X6). A prefix rule for "open a pull request" would also allow
// everything beneath that path, a review or a merge among it; an exact rule
// allows the one request.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { EgressRule } from '@fwa/core';
import { checkEgressParameters, createEgressProxy, matchRule, pathAllowed } from '../src/index.ts';
import { CODER, GITHUB_TOKEN, MODEL_KEY, NO_USAGE, noMint, fakeTransport, host, parameters, request, rule, secrets, url } from './support.ts';

const never = new AbortController().signal;
const PULLS = '/repos/acme/app/pulls';

function exact(id: string, methods: EgressRule['methods'], path: string): EgressRule {
  return { id, roles: [CODER], host: host('api.github.com'), methods, path: { kind: 'Exact', path } };
}

test('E2: an exact rule allows its one path and nothing beneath or beside it', () => {
  const allowed = { kind: 'Exact', path: PULLS } as const;
  assert.equal(pathAllowed(PULLS, allowed), true);
  for (const other of [`${PULLS}/7`, `${PULLS}/7/merge`, `${PULLS}/7/reviews`, `${PULLS}/`, `${PULLS}x`, '/repos/acme/app', '/repos/acme/app/PULLS', '/']) {
    assert.equal(pathAllowed(other, allowed), false, other);
  }
  // The same path as a prefix allows what lies beneath it: that is the difference.
  assert.equal(pathAllowed(`${PULLS}/7/merge`, { kind: 'Prefix', prefix: PULLS }), true);
  // A path that does not start at the root allows nothing.
  assert.equal(pathAllowed('pulls', { kind: 'Exact', path: 'pulls' }), false);
});

test('E2: an exact rule matches by role, host, method and the one path', () => {
  const rules = [exact('open-pull-request', ['POST'], PULLS)];
  const matched = matchRule(rules, CODER, 'POST', url(`https://api.github.com${PULLS}`));
  assert.ok(matched.kind === 'Some' && matched.value.id === 'open-pull-request');
  // The query is not part of the path.
  assert.equal(matchRule(rules, CODER, 'POST', url(`https://api.github.com${PULLS}?draft=true`)).kind, 'Some');
  assert.equal(matchRule(rules, CODER, 'PUT', url(`https://api.github.com${PULLS}`)).kind, 'None');
  assert.equal(matchRule(rules, CODER, 'POST', url(`https://api.github.com${PULLS}/7/reviews`)).kind, 'None');
  assert.equal(matchRule(rules, CODER, 'POST', url(`https://uploads.github.com${PULLS}`)).kind, 'None');
});

test('E2: through the proxy, a request beneath an exact rule is denied and nothing is sent', async () => {
  const fake = fakeTransport(() => ({ status: 201, body: '{}' }));
  const proxy = createEgressProxy({ parameters: parameters({ rules: [exact('open-pull-request', ['POST'], PULLS)] }), secrets, transport: fake.transport, mint: noMint, initialUsage: NO_USAGE, handedOut: [] });

  for (const [method, path] of [
    ['PUT', `${PULLS}/7/merge`],
    ['POST', `${PULLS}/7/reviews`],
    ['POST', `${PULLS}/`],
    ['PATCH', PULLS],
    // Dot segments are resolved before the rule is read, so this is the merge it resolves to.
    ['PUT', `${PULLS}/../pulls/7/merge`],
  ] as const) {
    const outcome = await proxy.request(request(method, `https://api.github.com${path}`, { body: '{}' }), never);
    assert.equal(outcome.kind, 'Denied', `${method} ${path}`);
  }
  assert.equal(fake.sent.length, 0, 'a denied request never reaches the transport');

  const opened = await proxy.request(request('POST', `https://api.github.com${PULLS}`, { body: '{"title":"t"}' }), never);
  assert.equal(opened.kind, 'Responded');
  assert.equal(fake.sent.length, 1);
  // A path written with dot segments is the path it resolves to, and is judged as that.
  const resolved = await proxy.request(request('POST', `https://api.github.com${PULLS}/../pulls`, { body: '{}' }), never);
  assert.equal(resolved.kind, 'Responded');
  assert.equal(fake.sent[1]?.url, `https://api.github.com${PULLS}`);
});

test('an exact path that is not in normal form is a parameter problem, as a prefix is', () => {
  const problems = checkEgressParameters(parameters({ rules: [exact('odd', ['POST'], '/repos/acme/app/../app/pulls')] }));
  assert.deepEqual(problems, [{ kind: 'PathPrefixNotNormalised', rule: 'odd', pathPrefix: '/repos/acme/app/../app/pulls' }]);
  assert.deepEqual(checkEgressParameters(parameters({ rules: [exact('fine', ['POST'], PULLS), rule('docs', 'docs.example.com', ['GET'], '/')] })), []);
});

test('X6: the redactor replaces each bound secret value with its marker, and says how many it found', async () => {
  const fake = fakeTransport(() => ({ status: 200 }));
  const proxy = createEgressProxy({ parameters: parameters(), secrets, transport: fake.transport, mint: noMint, initialUsage: NO_USAGE, handedOut: [] });
  const redact = await proxy.redactor();
  const redacted = redact(`the header was "Bearer ${GITHUB_TOKEN}" and the key ${MODEL_KEY}; ${GITHUB_TOKEN} again`);
  assert.equal(redacted.text, 'the header was "Bearer [REDACTED:github-token]" and the key [REDACTED:model-key]; [REDACTED:github-token] again');
  assert.equal(redacted.redactions, 3);
  assert.deepEqual(redact('nothing secret here'), { text: 'nothing secret here', redactions: 0 });
  assert.equal(fake.sent.length, 0, 'redacting sends nothing');
});
