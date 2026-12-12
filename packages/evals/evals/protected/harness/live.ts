// Live runs (17.2): the real vendors, with a credential that only this
// process holds. The agent under evaluation runs in another process with a
// placeholder where the key would be; its requests arrive here, at a relay on
// the loopback interface, and leave through this revision's own egress proxy,
// which checks them against the evaluation's rules, attaches the key and
// redacts it from what comes back. The key is never sent to the agent's process.
//
// The relay is also where a live run's tokens and money are counted (W3): it
// reads the vendor's usage from each answer as it passes, as `fwa egress serve`
// does, and the agent's process cannot change what it counts. A model call it
// cannot count is not made.

import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { EffectId, TokenCount, err, ok } from '@fwa/core';
import type { ModelPricing, ModelUsage } from '@fwa/core';
import { EDGE_ROUTES, EgressDeniedError, UsageMeter, ZERO_USAGE, attachedHeaderNames, createCredentialMint, keepNowhere, createEgressProxy, environmentSecrets, fetchTransport } from '@fwa/egress';
import type { EdgeProvider, EdgeTokens, EgressProxy } from '@fwa/egress';
import type { Config, DecisionsConfig } from '@fwa/runtime';
import { decisionBound, decisionServiceAt, decisionUsageIn } from './decision-relay.ts';
import type { ModelProvider } from '@fwa/ports';
import { RELAY_METHOD, RELAY_TARGET, RELAY_TOKEN } from '../../src/drivers/driver-request.ts';
import type { Judge } from './grade-session.ts';
import { priceOf, tally } from './measured.ts';
import type { Measured } from './measured.ts';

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
  const transport = fetchTransport(access.fetch);
  return createEgressProxy({
    parameters: config.egress,
    secrets: environmentSecrets(config.secrets.names, access.environment),
    transport,
    mint: createCredentialMint({ transport, now: Date.now, keep: keepNowhere }),
    initialUsage: { session: ZERO_USAGE, perRole: [] },
    // A live run starts from nothing: no token was handed out before it.
    handedOut: [],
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
  /** What the model calls and the decision requests it relayed used. Final once `close` has resolved: a call still open then is settled first. */
  readonly measured: () => Measured;
  readonly close: () => Promise<void>;
}

function tokenCount(value: number): TokenCount {
  const parsed = TokenCount.parse(value);
  if (!parsed.ok) throw new Error(`not a token count: ${value}`);
  return parsed.value;
}

function usageOf(tokens: EdgeTokens): ModelUsage {
  return { input: tokenCount(tokens.input), output: tokenCount(tokens.output), cacheRead: tokenCount(tokens.cacheRead), cacheWrite: tokenCount(tokens.cacheWrite) };
}

/** How a relayed request is counted. */
type Metering =
  /** Not a model call: it is relayed, if the rules allow it, and counts nothing. */
  | { readonly kind: 'NotAModelCall' }
  | { readonly kind: 'Refused'; readonly reason: string }
  /**
   * A model call. `bound` is what it is counted as when the answer does not say
   * what it used: every byte of the request as an input token, and the
   * request's own output limit, as `fwa egress serve` counts it.
   */
  | { readonly kind: 'Metered'; readonly provider: EdgeProvider; readonly pricing: ModelPricing; readonly bound: ModelUsage };

/** The vendor's endpoints whose answers the relay can read the usage of: the routes of `fwa egress serve` (29.4). */
const MODEL_ENDPOINTS = Object.values(EDGE_ROUTES).map((route) => ({ ...route, url: new URL(route.upstream) }));

function meteringOf(config: Config, target: string, body: Uint8Array): Metering {
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    return { kind: 'Refused', reason: `${target} is not an address` };
  }
  const endpoint = MODEL_ENDPOINTS.find((candidate) => candidate.url.origin === url.origin && candidate.url.pathname === url.pathname);
  if (endpoint === undefined) {
    // Any other path on a vendor's host could be a model call the relay cannot count, so none is made.
    if (MODEL_ENDPOINTS.some((candidate) => candidate.url.host === url.host)) {
      return { kind: 'Refused', reason: `the evaluation relay passes to ${url.host} only the model calls it can count: ${MODEL_ENDPOINTS.map((candidate) => candidate.upstream).join(' and ')}` };
    }
    return { kind: 'NotAModelCall' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  } catch {
    return { kind: 'Refused', reason: 'a model call\'s body is not JSON in UTF-8' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { kind: 'Refused', reason: 'a model call\'s body is not a JSON object' };
  const fields = parsed as { readonly [key: string]: unknown };
  const model = fields['model'];
  const limit = fields[endpoint.outputLimit];
  if (typeof model !== 'string' || model === '') return { kind: 'Refused', reason: 'a model call must name its model' };
  if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1) return { kind: 'Refused', reason: `a model call must say "${endpoint.outputLimit}": without it what it may cost has no bound` };
  const pricing = priceOf(config, endpoint.provider, model);
  if (pricing.kind === 'None') return { kind: 'Refused', reason: `the evaluation's configuration names no ${endpoint.provider} model "${model}", so what a call to it costs is not known` };
  return { kind: 'Metered', provider: endpoint.provider, pricing: pricing.value, bound: usageOf({ input: body.length, output: limit, cacheRead: 0, cacheWrite: 0 }) };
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
export async function startRelay(config: Config, access: LiveAccess, decisions: DecisionsConfig): Promise<Relay> {
  const proxy = proxyFor(config, access);
  const token = randomUUID();
  let requests = 0;
  const used = tally();
  // Every request being handled, so that closing waits until each has been counted.
  const handling = new Set<Promise<void>>();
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
    // 27.2: a decision request is made as the service's own tool-less role, the only one its rules let reach it, and counted apart.
    const service = decisionServiceAt(decisions, method, header(RELAY_TARGET));
    if (service !== undefined) {
      const asked = proxy.fetchFor(service.role, { kind: 'Decision', effect: call }, () => undefined);
      let answer: Response;
      try {
        answer = await asked(header(RELAY_TARGET), { method, headers, body: sent, redirect: 'manual', signal: ended.signal });
      } catch (cause) {
        if (!(cause instanceof EgressDeniedError)) used.addDecision(decisionBound(sent), service.pricing);
        outgoing.writeHead(cause instanceof EgressDeniedError ? 403 : 502).end(cause instanceof Error ? cause.message : 'the request failed');
        return;
      }
      // An answer is a few hundred bytes: read whole, then counted, then handed on.
      const billed = answer.status >= 200 && answer.status < 300;
      let text: string;
      try {
        text = await answer.text();
      } catch (cause) {
        // Cut part way: the service may have billed it, and what it used is not known.
        if (billed) used.addDecision(decisionBound(sent), service.pricing);
        throw cause;
      }
      if (billed) used.addDecision(decisionUsageIn(service, text) ?? decisionBound(sent), service.pricing);
      const kept: [string, string][] = [];
      answer.headers.forEach((value, name) => {
        if (!HOP_HEADERS.includes(name)) kept.push([name, value]);
      });
      outgoing.writeHead(answer.status, kept).end(text);
      return;
    }
    const metering = meteringOf(config, header(RELAY_TARGET), sent);
    if (metering.kind === 'Refused') {
      outgoing.writeHead(403).end(metering.reason);
      return;
    }
    // Counts a model call once it has ended: what its answer said it used, or its bound.
    const settle = (said: ModelUsage | 'Unknown' | 'NotBilled'): void => {
      if (metering.kind !== 'Metered' || said === 'NotBilled') return;
      used.add(said === 'Unknown' ? metering.bound : said, metering.pricing);
    };
    const relayed = proxy.fetchFor(config.rootRole, { kind: 'Model', effect: call }, () => undefined);
    let response: Response;
    try {
      response = await relayed(header(RELAY_TARGET), { method, headers, ...(method === 'GET' || method === 'HEAD' ? {} : { body: sent }), redirect: 'manual', signal: ended.signal });
    } catch (cause) {
      // Refused before it left, it cost nothing; failed after, the vendor may have billed it.
      settle(cause instanceof EgressDeniedError ? 'NotBilled' : 'Unknown');
      // A refusal is an answer, and the agent's process sees it as one.
      outgoing.writeHead(cause instanceof EgressDeniedError ? 403 : 502).end(cause instanceof Error ? cause.message : 'the request failed');
      return;
    }
    // A vendor bills only what it answered with success; an answer it did not bill says nothing that is counted.
    const billed = response.status >= 200 && response.status < 300;
    const meter = metering.kind === 'Metered' && billed ? new UsageMeter(metering.provider, (response.headers.get('content-type') ?? '').toLowerCase().startsWith('text/event-stream')) : undefined;
    const answered: [string, string][] = [];
    response.headers.forEach((value, name) => {
      if (!HOP_HEADERS.includes(name)) answered.push([name, value]);
    });
    outgoing.writeHead(response.status, answered);
    try {
      if (response.body !== null) {
        for await (const chunk of response.body) {
          meter?.push(chunk);
          outgoing.write(chunk);
        }
      }
    } catch (cause) {
      // Cut part way: what was used is not known.
      settle(billed ? 'Unknown' : 'NotBilled');
      throw cause;
    }
    outgoing.end();
    if (meter === undefined) return settle('NotBilled');
    const tokens = meter.end();
    settle(tokens.kind === 'Some' ? usageOf(tokens.value) : 'Unknown');
  };

  const server = createServer((incoming, outgoing) => {
    const handled = handle(incoming, outgoing).catch((cause: unknown) => {
      // Once the answer has begun, text added to it would read as the vendor's: the connection is cut instead.
      if (outgoing.headersSent) outgoing.destroy();
      else outgoing.writeHead(502).end(cause instanceof Error ? cause.message : 'the relay failed');
    });
    handling.add(handled);
    void handled.finally(() => handling.delete(handled));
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
    measured: used.read,
    close: async () => {
      await new Promise<void>((resolve) => {
        for (const request of inFlight) request.abort(new Error('the run has ended'));
        server.closeAllConnections();
        server.close(() => resolve());
      });
      // A call ended just now is counted before the run's measurements are read.
      await Promise.all(handling);
    },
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
