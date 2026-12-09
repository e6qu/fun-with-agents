// The deployment's egress hooks on Cloudflare (26.3, H5; finding M7), in
// local workerd: a BeforeEgress hook judges a request on the agent's side, in
// the agent object, before it is handed to the egress Worker. A request it
// refuses is not sent, and the model is told why; one it allows goes on to the
// egress Worker's rules and reaches the network. `web_fetch` is judged at the
// tool call's gate, as on every host; a package's download, which is not a
// tool's own request, at the egress point. Each verdict is an event of the log.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { call, reply, say } from '@fwa/evals';
import { NUMPY_WHEEL, SessionClient, WHEEL_BASE, cloudflareConfig, startHost, stops } from './support/host.ts';
import type { Host, LoggedEvent } from './support/host.ts';

let host: Host;
let session: SessionClient;

const HIDDEN = `${WHEEL_BASE}hidden/notes.txt`;
const OPEN = `${WHEEL_BASE}open/notes.txt`;

before(async () => {
  const config = JSON.parse(cloudflareConfig()) as { hooks: unknown[] };
  const any = { kind: 'Any' };
  config.hooks = [
    {
      kind: 'Program',
      name: 'nothing-hidden',
      points: ['BeforeEgress'],
      source:
        'if (event.path.includes("/hidden/")) return { kind: "Deny", reason: "nothing hidden is fetched" }; ' +
        'if (event.path.endsWith(".whl")) return { kind: "Deny", reason: "no wheel is downloaded" }; return { kind: "Allow" };',
      filter: { tools: any, roles: any, hosts: any },
    },
  ];
  host = await startHost('egress-hooks', 'scripted', JSON.stringify(config));
  session = await SessionClient.connect(host.origin(), 'egress-hooks');
});

after(async () => {
  session?.close();
  await host?.close();
});

const ref = (event: LoggedEvent): { readonly kind: string; readonly call?: string } => event['ref'] as { kind: string; call?: string };

function result(log: readonly LoggedEvent[], callId: string): string {
  const event = log.findLast((entry) => entry.kind === 'tool_result' && ref(entry).kind === 'Model' && ref(entry).call === callId);
  if (event === undefined) throw new Error(`no result for ${callId}`);
  const outcome = event['outcome'] as { kind: string; content: { text: string } };
  return `${outcome.kind}: ${outcome.content.text}`;
}

test('26.3, H5 on Cloudflare: a BeforeEgress hook refuses a request on the agent\'s side, so it is never sent, and allows another, which the egress Worker sends; each verdict is in the log', { timeout: 180_000 }, async () => {
  const before = host.upstream.asked.length;
  await session.send(JSON.stringify([reply(call('h1', 'web_fetch', { url: HIDDEN }), call('h2', 'web_fetch', { url: OPEN })), reply(say('One was refused.'))]));
  const log = await session.settled(1, 120_000);
  assert.deepEqual(stops(log), ['Completed']);

  // Judged at the gate of each call: the refused one is denied as the hook's, and never becomes a request.
  const verdicts = log.filter((event) => event.kind === 'hook_verdict').map((event) => (event['answer'] as { verdict: { kind: string } }).verdict.kind);
  assert.deepEqual(verdicts, ['Deny', 'Allow']);
  const denied = log.find((event) => event.kind === 'policy_denied' && ref(event).call === 'h1')?.['denial'];
  assert.deepEqual(denied, { kind: 'HookDenied', hook: 'nothing-hidden', reason: 'nothing hidden is fetched' });
  assert.equal(log.filter((event) => event.kind === 'tool_call' && ref(event).call === 'h1').length, 0);
  assert.match(result(log, 'h2'), /^Succeeded: HTTP 404/);
  assert.deepEqual(host.upstream.asked.slice(before), [`GET ${OPEN}`], 'only the allowed request reached the network');
});

test('26.3, M7 on Cloudflare: a package\'s download is judged at the egress point; refused there, nothing is fetched, and the install fails with the hook\'s reason', { timeout: 180_000 }, async () => {
  const before = host.upstream.asked.length;
  const text = JSON.stringify([reply(call('p1', 'install', { packages: ['numpy'] })), reply(say('It was refused.'))]);
  await session.send(text);
  const log = await session.logWhen('the second turn to end', (events) => events.filter((event) => event.kind === 'stopped').length >= 2, 120_000);
  const turn = log.slice(log.findLastIndex((event) => event.kind === 'user_message' && event['text'] === text));
  assert.deepEqual(stops(turn), ['Completed']);
  assert.match(result(turn, 'p1'), /no wheel is downloaded/);
  const judged = turn.filter((event) => event.kind === 'egress_hook').map((event) => [event['hook'], (event['event'] as { path: string }).path, (event['answer'] as { verdict?: { kind: string } }).verdict?.kind]);
  assert.deepEqual(judged, [[{ point: 'BeforeEgress', hook: 'nothing-hidden' }, `/pyodide/v314.0.8/full/${NUMPY_WHEEL}`, 'Deny']]);
  assert.deepEqual(host.upstream.asked.slice(before), [], 'the wheel was never asked for');
});
