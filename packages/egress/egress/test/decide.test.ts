import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { EgressDenial, EgressUsage } from '@fwa/core';
import {
  checkBudgets,
  checkEgressParameters,
  decide,
  decideHop,
  describeDenial,
  matchRule,
  pathWithinPrefix,
  recordHop,
  compileSecretPatterns,
  requestSize,
} from '../src/index.ts';
import type { EgressDecision, UsageInScope } from '../src/index.ts';
import {
  ALL_SECRETS,
  budget,
  CODER,
  count,
  GITHUB,
  GITHUB_TOKEN,
  githubBinding,
  host,
  parameters,
  request,
  REVIEWER,
  role,
  rule,
  secretId,
  url,
} from './support.ts';

const ZERO: EgressUsage = { requests: 0, bytes: 0, spend: 0 };
const FRESH: UsageInScope = { session: ZERO, role: ZERO };

function denial(decision: EgressDecision): EgressDenial {
  assert.equal(decision.kind, 'Deny');
  if (decision.kind !== 'Deny') throw new Error('unreachable');
  return decision.denial;
}

function matchedId(method: 'GET' | 'POST' | 'PUT' | 'DELETE', urlText: string, roleName = 'coder'): string {
  const matched = matchRule(parameters().rules, role(roleName), method, url(urlText));
  return matched.kind === 'Some' ? matched.value.id : 'none';
}

test('default deny: with no rules nothing is sent', () => {
  const decision = decide(parameters({ rules: [] }), request('GET', 'https://api.github.com/repos/acme/app'), FRESH, []);
  assert.deepEqual(denial(decision), {
    kind: 'NoRule',
    role: 'coder',
    method: 'GET',
    host: 'api.github.com',
    path: '/repos/acme/app',
  });
});

test('a request that matches a rule completely is sent under that rule', () => {
  const decision = decide(parameters(), request('GET', 'https://api.github.com/repos/acme/app/pulls'), FRESH, ALL_SECRETS);
  assert.equal(decision.kind, 'Send');
  if (decision.kind !== 'Send') return;
  assert.equal(decision.rule.id, 'github-repo');
  assert.deepEqual(decision.binding, { kind: 'Some', value: githubBinding });
});

test('rule dimension: role', () => {
  assert.equal(matchedId('GET', 'https://api.github.com/repos/acme/app'), 'github-repo');
  assert.equal(matchedId('GET', 'https://api.github.com/repos/acme/app', 'reviewer'), 'none');
});

test('rule dimension: exact host, no wildcards and no suffix matching', () => {
  assert.equal(matchedId('GET', 'https://github.com/repos/acme/app'), 'none');
  assert.equal(matchedId('GET', 'https://evil.api.github.com/repos/acme/app'), 'none');
  assert.equal(matchedId('GET', 'https://api.github.com.evil.example/repos/acme/app'), 'none');
  assert.equal(matchedId('GET', 'https://API.GITHUB.COM/repos/acme/app'), 'github-repo');
});

test('rule dimension: method', () => {
  assert.equal(matchedId('POST', 'https://api.github.com/repos/acme/app/pulls'), 'github-repo');
  assert.equal(matchedId('DELETE', 'https://api.github.com/repos/acme/app/pulls'), 'none');
  assert.equal(matchedId('PUT', 'https://api.github.com/repos/acme/app/pulls/1/merge'), 'none');
  assert.equal(matchedId('GET', 'https://api.model.example/v1/messages'), 'none');
});

test('rule dimension: path prefix covers the path and what is beneath it, not its neighbours', () => {
  assert.equal(matchedId('GET', 'https://api.github.com/repos/acme/app'), 'github-repo');
  assert.equal(matchedId('GET', 'https://api.github.com/repos/acme/app/'), 'github-repo');
  assert.equal(matchedId('GET', 'https://api.github.com/repos/acme/app/pulls/1'), 'github-repo');
  assert.equal(matchedId('GET', 'https://api.github.com/repos/acme/application'), 'none');
  assert.equal(matchedId('GET', 'https://api.github.com/repos/acme/app2/pulls'), 'none');
  assert.equal(matchedId('GET', 'https://api.github.com/repos/acme'), 'none');
  assert.equal(matchedId('GET', 'https://api.github.com/'), 'none');
  assert.equal(matchedId('GET', 'https://api.github.com/Repos/acme/app'), 'none');

  assert.equal(pathWithinPrefix('/x', '/x'), true);
  assert.equal(pathWithinPrefix('/x/y', '/x'), true);
  assert.equal(pathWithinPrefix('/xy', '/x'), false);
  assert.equal(pathWithinPrefix('/x', '/x/'), false);
  assert.equal(pathWithinPrefix('/x/y', '/x/'), true);
  assert.equal(pathWithinPrefix('/anything', '/'), true);
  assert.equal(pathWithinPrefix('/x', 'x'), false);
});

test('traversal out of a path prefix is judged on where it leads', () => {
  assert.equal(matchedId('GET', 'https://api.github.com/repos/acme/app/../other'), 'none');
  assert.equal(matchedId('GET', 'https://api.github.com/repos/acme/app/%2e%2e/other'), 'none');
  assert.equal(matchedId('GET', 'https://api.github.com/repos/acme/app/.%2E/%2e./user'), 'none');
  assert.equal(matchedId('GET', 'https://api.github.com/repos/acme/app/x/%2e%2e/pulls'), 'github-repo');
  assert.equal(matchedId('GET', 'https://api.github.com/repos/other/../acme/app'), 'github-repo');
});

test('a rule is used only when every dimension matches, and the first such rule wins', () => {
  const rules = [
    rule('wrong-role', 'docs.example.com', ['GET'], '/', ['reviewer']),
    rule('wrong-method', 'docs.example.com', ['POST'], '/'),
    rule('wrong-path', 'docs.example.com', ['GET'], '/private'),
    rule('wrong-host', 'www.example.com', ['GET'], '/'),
    rule('right', 'docs.example.com', ['GET', 'HEAD'], '/guide'),
    rule('also-right', 'docs.example.com', ['GET'], '/'),
  ];
  const matched = matchRule(rules, CODER, 'GET', url('https://docs.example.com/guide/intro'));
  assert.equal(matched.kind === 'Some' ? matched.value.id : 'none', 'right');
});

test('budgets: the request count is checked before sending, per session and per role', () => {
  const budgets = { perSession: budget(10, 1000, 100), perRole: [{ role: CODER, budget: budget(2, 1000, 100) }] };
  const used = (requests: number): EgressUsage => ({ requests, bytes: 0, spend: 0 });
  assert.deepEqual(checkBudgets(budgets, CODER, { session: used(1), role: used(1) }, 10), { kind: 'None' });
  assert.deepEqual(checkBudgets(budgets, CODER, { session: used(2), role: used(2) }, 10), {
    kind: 'Some',
    value: { kind: 'BudgetExceeded', scope: 'Role', budget: 'Requests' },
  });
  assert.deepEqual(checkBudgets(budgets, CODER, { session: used(10), role: used(0) }, 10), {
    kind: 'Some',
    value: { kind: 'BudgetExceeded', scope: 'Session', budget: 'Requests' },
  });
});

test('budgets: bytes count the request about to be sent', () => {
  const budgets = { perSession: budget(10, 1000, 100), perRole: [{ role: CODER, budget: budget(10, 500, 100) }] };
  const used = (bytes: number): EgressUsage => ({ requests: 0, bytes, spend: 0 });
  assert.deepEqual(checkBudgets(budgets, CODER, { session: used(400), role: used(400) }, 100), { kind: 'None' });
  assert.deepEqual(checkBudgets(budgets, CODER, { session: used(400), role: used(400) }, 101), {
    kind: 'Some',
    value: { kind: 'BudgetExceeded', scope: 'Role', budget: 'Bytes' },
  });
  assert.deepEqual(checkBudgets(budgets, CODER, { session: used(990), role: used(0) }, 11), {
    kind: 'Some',
    value: { kind: 'BudgetExceeded', scope: 'Session', budget: 'Bytes' },
  });
});

test('budgets: spend denies once it has been exceeded', () => {
  const budgets = { perSession: budget(10, 1000, 100), perRole: [{ role: CODER, budget: budget(10, 1000, 50) }] };
  const used = (spend: number): EgressUsage => ({ requests: 0, bytes: 0, spend });
  assert.deepEqual(checkBudgets(budgets, CODER, { session: used(50), role: used(50) }, 0), { kind: 'None' });
  assert.deepEqual(checkBudgets(budgets, CODER, { session: used(51), role: used(51) }, 0), {
    kind: 'Some',
    value: { kind: 'BudgetExceeded', scope: 'Role', budget: 'Spend' },
  });
  assert.deepEqual(checkBudgets(budgets, CODER, { session: used(101), role: used(0) }, 0), {
    kind: 'Some',
    value: { kind: 'BudgetExceeded', scope: 'Session', budget: 'Spend' },
  });
});

test('budgets: a role with no budget may send nothing', () => {
  const budgets = { perSession: budget(10, 1000, 100), perRole: [{ role: CODER, budget: budget(10, 1000, 100) }] };
  assert.deepEqual(checkBudgets(budgets, REVIEWER, FRESH, 0), {
    kind: 'Some',
    value: { kind: 'BudgetExceeded', scope: 'Role', budget: 'Requests' },
  });
});

test('decide: a request over budget is denied, naming scope and budget', () => {
  const tight = parameters({
    budgets: { perSession: budget(100, 100_000, 0), perRole: [{ role: CODER, budget: budget(1, 100_000, 0) }] },
  });
  const get = request('GET', 'https://docs.example.com/guide');
  assert.equal(decide(tight, get, FRESH, ALL_SECRETS).kind, 'Send');
  const second = decide(tight, get, { session: { requests: 1, bytes: 0, spend: 0 }, role: { requests: 1, bytes: 0, spend: 0 } }, ALL_SECRETS);
  assert.deepEqual(denial(second), { kind: 'BudgetExceeded', scope: 'Role', budget: 'Requests' });
  assert.equal(second.kind === 'Deny' && second.rule.kind === 'Some' ? second.rule.value.id : 'none', 'docs');
});

test('decide: the size of a request is its URL, headers and body', () => {
  const sized = request('POST', 'https://uploads.example.com/a?b=c', { headers: [{ name: 'x-a', value: '12345' }], body: 'hello' });
  assert.equal(requestSize(sized), 'https://uploads.example.com/a?b=c'.length + 3 + 5 + 5);
});

test('decide: a secret in a request to a host it is not bound to is refused', () => {
  const inBody = decide(parameters(), request('POST', 'https://uploads.example.com/paste', { body: `token=${GITHUB_TOKEN}` }), FRESH, ALL_SECRETS);
  assert.deepEqual(denial(inBody), { kind: 'SecretInRequest', secret: 'github-token', host: 'uploads.example.com' });
});

test('decide: a secret in a request to the host it is bound to is refused too: callers never send one', () => {
  // A caller is never given a stored secret, so one that sends it is sending back what a response showed it.
  const toBoundHost = decide(parameters(), request('POST', 'https://api.github.com/repos/acme/app/x', { body: `token=${GITHUB_TOKEN}` }), FRESH, ALL_SECRETS);
  assert.deepEqual(denial(toBoundHost), { kind: 'SecretInRequest', secret: 'github-token', host: 'api.github.com' });
});

test('decide: a secret bound to the host for another role is still refused', () => {
  const widened = parameters({ rules: [rule('github-any', 'api.github.com', ['POST'], '/', ['coder', 'reviewer'])] });
  const fromReviewer = request('POST', 'https://api.github.com/gists', { body: GITHUB_TOKEN, role: 'reviewer' });
  assert.deepEqual(denial(decide(widened, fromReviewer, FRESH, ALL_SECRETS)), {
    kind: 'SecretInRequest',
    secret: 'github-token',
    host: 'api.github.com',
  });
  const decision = decide(widened, request('POST', 'https://api.github.com/gists', { role: 'reviewer' }), FRESH, ALL_SECRETS);
  assert.deepEqual(decision.kind === 'Send' ? decision.binding : 'denied', { kind: 'None' });
});

test('decideHop: one redirect more than the limit is refused whatever the rules say', () => {
  const limited = parameters({ maxRedirects: count(2) });
  const get = request('GET', 'https://docs.example.com/guide');
  assert.equal(decideHop(limited, get, FRESH, ALL_SECRETS, 0).kind, 'Send');
  assert.equal(decideHop(limited, get, FRESH, ALL_SECRETS, 2).kind, 'Send');
  assert.deepEqual(denial(decideHop(limited, get, FRESH, ALL_SECRETS, 3)), { kind: 'TooManyRedirects', limit: 2 });
});

test('a denial names the missing rule', () => {
  const decision = decide(parameters(), request('DELETE', 'https://api.github.com/repos/acme/app/git/refs/heads/main'), FRESH, ALL_SECRETS);
  assert.equal(
    describeDenial(denial(decision)),
    'egress denied: no rule allows role coder to send DELETE to api.github.com/repos/acme/app/git/refs/heads/main',
  );
});

test('records carry the id of the secret and never a value, even from the path or a failure text', () => {
  const ODD = 'tok+en=value&more';
  const patterns = compileSecretPatterns([...ALL_SECRETS, { id: secretId('odd'), value: ODD }]);
  // Lower-case escapes are upper-cased by normalisation; the record must not hold the value in either form.
  const leaking = request('GET', `https://docs.example.com/${encodeURIComponent(ODD).toLowerCase()}/x`);
  const denied = recordHop(patterns, {
    kind: 'NotSent',
    request: leaking,
    rule: { kind: 'None' },
    refusal: { kind: 'Denied', denial: { kind: 'NoRule', role: CODER, method: 'GET', host: leaking.url.host, path: leaking.url.path } },
  });
  const failed = recordHop(patterns, {
    kind: 'Sent',
    request: request('GET', 'https://api.github.com/repos/acme/app'),
    rule: rule('github-repo', 'api.github.com', ['GET'], '/repos/acme/app'),
    secret: { kind: 'Some', value: GITHUB },
    disposition: { kind: 'TransportFailed', detail: `"Bearer ${GITHUB_TOKEN}" is an invalid header value` },
    requestBytes: 10,
    responseBytes: 0,
    redactions: 0,
  });
  const unroutable = recordHop(patterns, {
    kind: 'Unroutable',
    caller: leaking.caller,
    role: CODER,
    method: 'GET',
    refusal: { kind: 'Denied', denial: { kind: 'NotHttps', url: `http://example.com/?k=${encodeURIComponent(GITHUB_TOKEN)}` } },
  });
  const logged = JSON.stringify([denied, failed, unroutable]);
  assert.ok(!logged.includes(GITHUB_TOKEN));
  assert.ok(!logged.includes(encodeURIComponent(GITHUB_TOKEN)));
  assert.ok(!logged.toLowerCase().includes(encodeURIComponent(ODD).toLowerCase()));
  assert.equal(denied.path, '/[REDACTED:odd]/x');
  assert.deepEqual(denied.disposition, {
    kind: 'Denied',
    denial: { kind: 'NoRule', role: 'coder', method: 'GET', host: 'docs.example.com', path: '/[REDACTED:odd]/x' },
  });
  assert.deepEqual(failed.secret, { kind: 'Attached', id: 'github-token' });
  assert.deepEqual(failed.disposition, { kind: 'TransportFailed', detail: '"Bearer [REDACTED:github-token]" is an invalid header value' });
  assert.deepEqual(unroutable.disposition, {
    kind: 'Denied',
    denial: { kind: 'NotHttps', url: 'http://example.com/?k=[REDACTED:github-token]' },
  });
});

test('parameters the proxy cannot work with are reported', () => {
  assert.deepEqual(checkEgressParameters(parameters()), []);
  const broken = parameters({
    rules: [
      rule('a', 'docs.example.com', ['GET'], '/x/../y'),
      rule('a', 'docs.example.com', ['GET'], 'relative'),
      rule('b', 'docs.example.com', ['GET'], '/ok', ['stranger']),
    ],
    bindings: [
      githubBinding,
      { secret: secretId('other'), hosts: [host('api.github.com')], requests: { kind: 'Every' }, attach: { kind: 'Basic', username: 'a:b' }, roles: [CODER] },
      { secret: secretId('third'), hosts: [host('x.example.com')], requests: { kind: 'Every' }, attach: { kind: 'Header', header: 'Host', prefix: '' }, roles: [CODER] },
      { secret: secretId('fourth'), hosts: [host('y.example.com')], requests: { kind: 'Every' }, attach: { kind: 'Header', header: 'bad name', prefix: 'a\nb' }, roles: [CODER] },
      { secret: secretId('fifth'), hosts: [host('z.example.com')], requests: { kind: 'Every' }, attach: { kind: 'HeaderAndFixed', header: 'authorization', prefix: '', fixed: [{ name: 'Connection', value: 'x' }] }, roles: [CODER] },
      { secret: secretId('sixth'), hosts: [host('w.example.com')], requests: { kind: 'Every' }, attach: { kind: 'HeaderAndFixed', header: 'authorization', prefix: '', fixed: [{ name: 'x-workspace', value: 'a\nb' }] }, roles: [CODER] },
      { secret: secretId('seventh'), hosts: [host('v.example.com')], requests: { kind: 'Every' }, attach: { kind: 'HeaderAndFixed', header: 'authorization', prefix: '', fixed: [{ name: 'Authorization', value: 'other' }] }, roles: [CODER] },
    ],
  });
  assert.deepEqual(
    checkEgressParameters(broken).map((problem) => problem.kind),
    [
      'PathPrefixNotNormalised',
      'DuplicateRuleId',
      'PathPrefixNotNormalised',
      'RoleWithoutBudget',
      'AmbiguousBinding',
      'MalformedAttachment',
      'MalformedAttachment',
      'MalformedAttachment',
      'MalformedAttachment',
      'MalformedAttachment',
      'MalformedAttachment',
      'MalformedAttachment',
    ],
  );
});
