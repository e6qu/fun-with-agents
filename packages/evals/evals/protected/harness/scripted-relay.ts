// The scripted model of a scripted run (17.2), played by the harness. The
// agent's process asks it for each reply over the loopback interface and is
// never handed the script; the harness counts the tokens of every reply it
// gives and prices them with the evaluation's own configuration. So a scripted
// run's usage, like a live run's, is measured where the model answers and not
// read from the session log the candidate's code writes (W3). The process can
// still choose which reply it asks for, which picks among the script's own
// numbers and makes up none.

import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { TokenCount } from '@fwa/core';
import type { ModelUsage } from '@fwa/core';
import { parseJson } from '@fwa/codec';
import type { Config, DecisionsConfig } from '@fwa/runtime';
import { RELAY_METHOD, RELAY_TARGET, RELAY_TOKEN, scriptedAnswer, scriptedAsk } from '../../src/drivers/driver-request.ts';
import type { DriverScript, ScriptedAnswer, ScriptedAsk } from '../../src/drivers/driver-request.ts';
import { PASSING_JUDGE, SCRIPTED_SUMMARY, SCRIPTED_USAGE, replyAt } from '../../src/scripted/scripted.ts';
import { decisionServiceAt, scriptedDecisionAnswer } from './decision-relay.ts';
import { priceOf, tally } from './measured.ts';
import type { Relay } from './live.ts';

function tokenCount(value: number): TokenCount {
  const parsed = TokenCount.parse(value);
  if (!parsed.ok) throw new Error(`not a token count: ${value}`);
  return parsed.value;
}

function usage(counts: { readonly input: number; readonly output: number }): ModelUsage {
  return { input: tokenCount(counts.input), output: tokenCount(counts.output), cacheRead: tokenCount(0), cacheWrite: tokenCount(0) };
}

/** The reply of a script to one ask, as the in-process scripted model would give it. */
export function answerFor(script: DriverScript, ask: ScriptedAsk): ScriptedAnswer {
  // The session's own acceptance judge passes whatever it is shown, as a scripted judge always has.
  if (ask.purpose === 'Judge') return { kind: 'Reply', parts: [{ say: PASSING_JUDGE }], usage: SCRIPTED_USAGE.judge };
  if (ask.purpose === 'Summary') return { kind: 'Reply', parts: [{ say: SCRIPTED_SUMMARY }], usage: SCRIPTED_USAGE.summary };
  // A script by agent has no replies for after a compaction: its agents' contexts are not compacted.
  const replies = script.kind === 'Single' ? script.replies : script.agents.find((entry) => entry.agent === ask.agent)?.replies;
  if (replies === undefined) return { kind: 'NoReply', detail: `there is no script for agent ${ask.agent === '' ? 'undefined' : ask.agent}` };
  const found = replyAt(replies, script.kind === 'Single' ? script.afterCompaction : [], { turn: ask.turn, compacted: ask.compacted });
  if (!found.ok) return { kind: 'NoReply', detail: found.error };
  return { kind: 'Reply', parts: found.value.parts, usage: { input: found.value.inputTokens, output: SCRIPTED_USAGE.turnOutput } };
}

async function text(incoming: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of incoming) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  return Buffer.concat(chunks).toString('utf8');
}

/** Starts the scripted model for one run. It answers only asks that carry the run's token. */
export async function startScriptedRelay(config: Config, script: DriverScript, decisions: DecisionsConfig): Promise<Relay> {
  const token = randomUUID();
  let requests = 0;
  const used = tally();
  const server = createServer((incoming, outgoing) => {
    const respond = async (): Promise<void> => {
      if (incoming.headers[RELAY_TOKEN] !== token) {
        outgoing.writeHead(403).end('not a request of this evaluation run');
        return;
      }
      requests += 1;
      const target = incoming.headers[RELAY_TARGET];
      if (typeof target === 'string') {
        // 27.2: a scripted run reaches no network. A decision request is answered by the stand-in, and counted as a live one is.
        const method = incoming.headers[RELAY_METHOD];
        const service = decisionServiceAt(decisions, typeof method === 'string' ? method : '', target);
        const sent = new TextEncoder().encode(await text(incoming));
        if (service === undefined) {
          outgoing.writeHead(403).end(`a scripted run does not reach the network: ${target} is not a decision service of this run`);
          return;
        }
        const answer = scriptedDecisionAnswer(service, sent);
        if (answer.used !== undefined) used.addDecision(answer.used, service.pricing);
        outgoing.writeHead(answer.status, { 'content-type': 'application/json' }).end(answer.body);
        return;
      }
      const ask = parseJson(scriptedAsk, await text(incoming));
      if (!ask.ok) {
        outgoing.writeHead(400).end(`the ask does not parse at ${ask.error.path}: expected ${ask.error.expected}`);
        return;
      }
      // Priced as a live call to the same model would be: by the configuration, never by what the ask says it costs.
      const pricing = priceOf(config, ask.value.provider, ask.value.model);
      if (pricing.kind === 'None') {
        outgoing.writeHead(400).end(`the evaluation's configuration names no ${ask.value.provider} model "${ask.value.model}"`);
        return;
      }
      const answer = answerFor(script, ask.value);
      if (answer.kind === 'Reply') used.add(usage(answer.usage), pricing.value);
      outgoing.writeHead(200, { 'content-type': 'application/json' }).end(scriptedAnswer.encode(answer));
    };
    respond().catch((cause: unknown) => {
      if (outgoing.headersSent) outgoing.destroy();
      else outgoing.writeHead(500).end(cause instanceof Error ? cause.message : 'the scripted model failed');
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    // The loopback interface only, as the live relay.
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('the scripted model has no port');
  return {
    url: `http://127.0.0.1:${address.port}/`,
    token,
    requests: () => requests,
    // Every reply is counted as it is given, before it is sent.
    measured: used.read,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
