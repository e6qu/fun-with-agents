import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HookName } from '@fwa/core';
import type { EgressRecord } from '@fwa/core';
import { EgressDeniedError, EgressTransportError, createEgressProxy, gatedEgress } from '../src/index.ts';
import type { EgressGate, GatedRequest, TransportRequest } from '../src/index.ts';
import { CODER, caller, fakeTransport, NO_USAGE, noMint, parameters, request, secrets } from './support.ts';
import type { Reply } from './support.ts';

const never = new AbortController().signal;
const HOOK = (() => {
  const parsed = HookName.parse('no-post');
  if (!parsed.ok) throw new Error('not a hook name');
  return parsed.value;
})();

/** A gate that refuses POST and notes what it was asked and told. */
function noPost(): { readonly gate: EgressGate; readonly seen: string[] } {
  const seen: string[] = [];
  const gate: EgressGate = async (asked: GatedRequest) => {
    seen.push(`before ${asked.method} ${asked.url.host}${asked.url.path}`);
    if (asked.method === 'POST') return { kind: 'Refused', hook: HOOK, reason: 'no posting' };
    return {
      kind: 'Passed',
      after: async (status) => {
        seen.push(`after ${status}`);
      },
    };
  };
  return { gate, seen };
}

function gated(respond: (sent: TransportRequest) => Reply): { readonly egress: ReturnType<typeof gatedEgress>; readonly sent: TransportRequest[]; readonly seen: string[] } {
  const fake = fakeTransport(respond);
  const proxy = createEgressProxy({ parameters: parameters(), secrets, transport: fake.transport, mint: noMint, initialUsage: NO_USAGE, handedOut: [] });
  const { gate, seen } = noPost();
  return { egress: gatedEgress(proxy, gate), sent: fake.sent, seen };
}

test('26.3: a request the gate refuses is not sent, and is recorded as refused by the hook it names', async () => {
  const { egress, sent, seen } = gated(() => ({ status: 200 }));
  const outcome = await egress.request(request('POST', 'https://uploads.example.com/files'), never);
  assert.equal(sent.length, 0);
  assert.deepEqual(seen, ['before POST uploads.example.com/files']);
  assert.ok(outcome.kind === 'Denied');
  const denial = { kind: 'HookDenied', hook: HOOK, reason: 'no posting', method: 'POST', host: 'uploads.example.com', path: '/files' };
  assert.deepEqual(outcome.denial, denial);
  assert.deepEqual(outcome.records, [
    { caller, role: CODER, rule: { kind: 'NoRule' }, method: 'POST', host: 'uploads.example.com', path: '/files', disposition: { kind: 'Denied', denial }, requestBytes: 0, responseBytes: 0, secret: { kind: 'NoSecret' }, redactions: 0 },
  ]);

  const records: EgressRecord[] = [];
  const fetch = egress.fetchFor(CODER, caller, (record) => records.push(record));
  await assert.rejects(fetch('https://uploads.example.com/files', { method: 'POST', body: 'x' }), (cause) => cause instanceof EgressDeniedError && cause.denial.kind === 'HookDenied');
  assert.equal(sent.length, 0);
  assert.equal(records[0]?.disposition.kind === 'Denied' && records[0].disposition.denial.kind, 'HookDenied');
});

test('26.3: a request the gate lets go is decided by the rules, and the gate is told its status, or 0 when the transport failed; a request the rules refuse is not told about', async () => {
  const { egress, seen } = gated((sent) => {
    if (sent.url.includes('/down')) throw new Error('connection reset');
    return { status: 404 };
  });
  assert.equal((await egress.request(request('GET', 'https://docs.example.com/page'), never)).kind, 'Responded');
  assert.equal((await egress.request(request('GET', 'https://docs.example.com/down'), never)).kind, 'TransportFailed');
  assert.equal((await egress.request(request('GET', 'https://elsewhere.example.com/'), never)).kind, 'Denied');

  const fetch = egress.fetchFor(CODER, caller, () => undefined);
  assert.equal((await fetch('https://docs.example.com/other')).status, 404);
  await assert.rejects(fetch('https://docs.example.com/down'), (cause) => cause instanceof EgressTransportError);
  // A URL the proxy cannot route is its to refuse and record; there is nothing for a hook to judge.
  await assert.rejects(fetch('http://docs.example.com/plain'), (cause) => cause instanceof EgressDeniedError && cause.denial.kind === 'NotHttps');

  assert.deepEqual(seen, [
    'before GET docs.example.com/page',
    'after 404',
    'before GET docs.example.com/down',
    'after 0',
    'before GET elsewhere.example.com/',
    'before GET docs.example.com/other',
    'after 404',
    'before GET docs.example.com/down',
    'after 0',
  ]);
});

test('26.3: a request the proxy refuses after a hop of it was sent is not told about, as for web_fetch', async () => {
  const { egress, sent, seen } = gated((hop) =>
    hop.url.endsWith('/moved') ? { status: 302, headers: [{ name: 'location', value: 'https://elsewhere.example.com/' }] } : { status: 200 },
  );
  const redirected = await egress.request(request('GET', 'https://docs.example.com/moved'), never);
  assert.ok(redirected.kind === 'Denied');
  assert.deepEqual(redirected.records.map((record) => record.disposition.kind), ['Sent', 'Denied']);
  await assert.rejects(egress.fetchFor(CODER, caller, () => undefined)('https://docs.example.com/moved'), (cause) => cause instanceof EgressDeniedError);
  assert.equal(sent.length, 2);
  assert.deepEqual(seen, ['before GET docs.example.com/moved', 'before GET docs.example.com/moved']);
});

test('26.3: an aborted request is not told about, in either form', async () => {
  const { egress, seen } = gated((sent) => {
    if (sent.signal.aborted) throw sent.signal.reason;
    return { status: 200 };
  });
  const aborted = new AbortController();
  aborted.abort(new Error('the effect was cancelled'));
  assert.equal((await egress.request(request('GET', 'https://docs.example.com/a'), aborted.signal)).kind, 'TransportFailed');
  await assert.rejects(egress.fetchFor(CODER, caller, () => undefined)('https://docs.example.com/b', { signal: aborted.signal }), /the effect was cancelled/);
  assert.deepEqual(seen, ['before GET docs.example.com/a', 'before GET docs.example.com/b']);
});
