// Live runs (17.2): the real vendors, with a credential that only this
// process holds. The agent under evaluation runs in another process with a
// placeholder where the key would be; its requests arrive here, at a relay on
// the loopback interface, and leave through this revision's own egress proxy,
// which checks them against the evaluation's rules, attaches the key and
// redacts it from what comes back. The key is never sent to the agent's process.

import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { EffectId, err, ok } from '@fwa/core';
import { EgressDeniedError, ZERO_USAGE, attachedHeaderNames, createEgressProxy, environmentSecrets, fetchTransport } from '@fwa/egress';
import type { EgressProxy } from '@fwa/egress';
import type { Config } from '@fwa/runtime';
import type { ModelProvider } from '@fwa/ports';
import { RELAY_METHOD, RELAY_TARGET, RELAY_TOKEN } from '../../src/drivers/driver-request.ts';
import type { Judge } from './grade-session.ts';

/** What a live run reaches the vendors with. Held by the harness alone. */
export interface LiveAccess {
  /** Where the evaluation credential is read from, by the egress proxy alone. */
  readonly environment: { readonly [name: string]: string | undefined };
  readonly fetch: typeof fetch;
  readonly providers: readonly ModelProvider[];
}

/** The environment variables the configuration names as secrets that hold nothing. A live run needs every one. */
export function missingSecrets(config: Config, environment: LiveAccess['environment']): readonly string[] {
  return config.secrets.names.map((entry) => entry.variable).filter((variable) => (environment[variable] ?? '') === '');
}

function proxyFor(config: Config, access: LiveAccess): EgressProxy {
  return createEgressProxy({
    parameters: config.egress,
    secrets: environmentSecrets(config.secrets.names, access.environment),
    transport: fetchTransport(access.fetch),
    initialUsage: { session: ZERO_USAGE, perRole: [] },
  });
}

function effect(text: string): EffectId {
  const parsed = EffectId.parse(text);
  if (!parsed.ok) throw new Error(`bad effect id ${text}`);
  return parsed.value;
}

export interface Relay {
  readonly url: string;
  /** What a request must carry to be relayed: nothing else on this machine is served. */
  readonly token: string;
  /** How many requests the relay was asked to make, counted here and not by the agent. */
  readonly requests: () => number;
  readonly close: () => Promise<void>;
}

/** Headers that describe one connection and must not be copied to the next. */
const HOP_HEADERS = ['host', 'connection', 'content-length', 'transfer-encoding', 'content-encoding', 'keep-alive', RELAY_TARGET, RELAY_METHOD, RELAY_TOKEN];

async function body(incoming: IncomingMessage): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const chunk of incoming) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  return new Uint8Array(Buffer.concat(chunks));
}

/**
 * Starts a relay for one run. Every request is made as the root role: the
 * agent's process says which role asks, and it is not believed. A request the
 * root role's rules do not allow is refused here whatever the agent's own
 * proxy decided.
 */
export async function startRelay(config: Config, access: LiveAccess): Promise<Relay> {
  const proxy = proxyFor(config, access);
  const token = randomUUID();
  let requests = 0;
  // A request still being made when its run ends, or when the agent's process stops waiting for it, is ended: it may be paid for.
  const inFlight = new Set<AbortController>();
  // The headers the bindings attach secrets in: whatever the agent's process put there is dropped.
  const secretHeaders = config.egress.bindings.flatMap((binding) => attachedHeaderNames(binding.attach).map((name) => name.toLowerCase()));

  const handle = async (incoming: IncomingMessage, outgoing: ServerResponse): Promise<void> => {
    const header = (name: string): string => {
      const value = incoming.headers[name];
      return typeof value === 'string' ? value : '';
    };
    if (header(RELAY_TOKEN) !== token) {
      outgoing.writeHead(403).end('not a request of this evaluation run');
      return;
    }
    requests += 1;
    // Named now: another request can arrive while this one's body is read.
    const call = effect(`evaluation-relay-${requests}`);
    const ended = new AbortController();
    inFlight.add(ended);
    outgoing.on('close', () => {
      ended.abort(new Error('the agent\'s process no longer waits for the answer'));
      inFlight.delete(ended);
    });
    const headers = new Headers();
    for (const [name, value] of Object.entries(incoming.headers)) {
      if (typeof value === 'string' && !HOP_HEADERS.includes(name) && !secretHeaders.includes(name)) headers.set(name, value);
    }
    const sent = await body(incoming);
    const method = header(RELAY_METHOD);
    const relayed = proxy.fetchFor(config.rootRole, { kind: 'Model', effect: call }, () => undefined);
    let response: Response;
    try {
      response = await relayed(header(RELAY_TARGET), { method, headers, ...(method === 'GET' || method === 'HEAD' ? {} : { body: sent }), redirect: 'manual', signal: ended.signal });
    } catch (cause) {
      // A refusal is an answer, and the agent's process sees it as one.
      outgoing.writeHead(cause instanceof EgressDeniedError ? 403 : 502).end(cause instanceof Error ? cause.message : 'the request failed');
      return;
    }
    const answered: [string, string][] = [];
    response.headers.forEach((value, name) => {
      if (!HOP_HEADERS.includes(name)) answered.push([name, value]);
    });
    outgoing.writeHead(response.status, answered);
    if (response.body !== null) for await (const chunk of response.body) outgoing.write(chunk);
    outgoing.end();
  };

  const server = createServer((incoming, outgoing) => {
    handle(incoming, outgoing).catch((cause: unknown) => {
      // Once the answer has begun, text added to it would read as the vendor's: the connection is cut instead.
      if (outgoing.headersSent) outgoing.destroy();
      else outgoing.writeHead(502).end(cause instanceof Error ? cause.message : 'the relay failed');
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    // The loopback interface only: nothing off this machine can reach the relay.
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('the relay has no port');
  return {
    url: `http://127.0.0.1:${address.port}/`,
    token,
    requests: () => requests,
    close: () =>
      new Promise<void>((resolve) => {
        for (const request of inFlight) request.abort(new Error('the run has ended'));
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/**
 * A judge on the given providers. `fetchFor` gives the connection for one
 * call: the harness's own egress proxy for a live run, none for a scripted one.
 * `run` names the run it judges, and no other judge's: each call's id is sent
 * as the vendor's idempotency key, and a vendor that remembers a key would
 * answer a call of another run with that run's judgment.
 */
export function judgeOn(providers: readonly ModelProvider[], fetchFor: (call: EffectId) => typeof fetch, deadlineMs: number, run: string): Judge {
  let calls = 0;
  return async (request) => {
    const provider = providers.find((candidate) => candidate.name === request.model.provider);
    if (provider === undefined) return err(`no provider "${request.model.provider}" is available to the harness`);
    calls += 1;
    const call = effect(`evaluation-judge-${run}-${calls}`);
    const answer = await provider.call(request, {
      idempotencyKey: call,
      signal: AbortSignal.timeout(deadlineMs),
      fetch: fetchFor(call),
      parseToolCall: () => {
        throw new Error('a judge is given no tools');
      },
      onDelta: () => undefined,
      image: () => {
        throw new Error('a judge is shown no images');
      },
    });
    if (!answer.ok) return err(`${answer.error.kind}${'detail' in answer.error ? `: ${answer.error.detail}` : ''}`);
    return ok({ text: answer.value.parts.flatMap((part) => (part.kind === 'Text' ? [part.text] : [])).join('\n'), usage: answer.value.usage });
  };
}

/** The judge of a live run: the configured judge role's model, called from this process through this process's egress proxy. */
export function liveJudge(config: Config, access: LiveAccess, run: string): Judge {
  const proxy = proxyFor(config, access);
  return judgeOn(access.providers, (call) => proxy.fetchFor(config.acceptanceJudge.role, { kind: 'Model', effect: call }, () => undefined), config.deadlines.callModel, run);
}
