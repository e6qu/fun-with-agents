// The client protocol over HTTP (design 21.4), written against the standard
// Request and Response so that every host with an HTTP server can serve it.
// Followed conversations are server-sent events. The path names the
// protocol's version.
//
//   GET  /v3/session
//   GET  /v3/conversations
//   GET  /v3/graph
//   GET  /v3/conversations/<id>/events?from=<seq>&limit=<count>
//   GET  /v3/conversations/<id>/follow?from=<seq>      text/event-stream
//   GET  /v3/conversations/<id>/files?path=<path>      one directory of the agent's workspace
//   GET  /v3/conversations/<id>/file?path=<path>&offset=<byte>&length=<bytes>
//   POST /v3/messages                                  { text, images, priority, trace? }
//   POST /v3/stop
//   GET  /v3/records
//   POST /v3/records                                   a bug or an improvement candidate (18.1)
//   POST /v3/signals                                   a signal query; the signals it picks (design 31)
//   GET  /v3/commands                                  the prompt templates the user may run (30.2)
//   POST /v3/commands                                  { line, priority }: runs "/name args"
//   GET  /v3/signals/source                            where the signals are kept (31)
//   GET  /v3/conversations/<id>/agent                  what an agent or a workflow is (32.3)
//   GET  /v3/conversations/<id>/layer                  an agent's layer against its base, as a diff
//   POST /v3/conversations/<id>/messages               { text, images, priority, trace? } to that agent
//   POST /v3/conversations/<id>/cancel                 stops the agent, or cancels the workflow
//   GET  /v3/turns                                     the main agent's turns (30.4), as `fwa turns`
//   GET  /v3/turns/<n>/diff                            one turn's diff, as `fwa turns <n>`
//   POST /v3/turns/<n>/rewind                          rewinds to the start of turn n, as `fwa rewind`
//   POST /v3/terminal                                  a request of the user's terminals (32.5); its answer
//   GET  /v3/decisions                                 the session's decisions (27.7)
//   POST /v3/decisions                                 a change to them, made by the user; the decisions with it made
//
// A message's trace may also come as a W3C `traceparent` header, as an
// instrumented HTTP client sends it; the body's, when it has one, is used.
// Every request carries `Authorization: Bearer <token>`. There are no cookies
// and no cross-origin headers: a page on another origin can neither read a
// response nor make the server act.

import { some } from '@fwa/core';
import { bearerToken } from '@fwa/egress';
import { client, parseJson } from '@fwa/codec';
import type { Codec } from '@fwa/codec';
import type { ClientService, Following } from './client.ts';

export const CLIENT_API_PREFIX = `/v${client.CLIENT_PROTOCOL_VERSION}/`;

/** The shortest token a server accepts as its secret. */
export const MIN_TOKEN_LENGTH = 32;

/** Whether `presented` is the token whose digest is `expected`. Every byte is compared, wherever the first difference is. */
export async function tokenMatches(presented: string, expected: Uint8Array): Promise<boolean> {
  return sameBytes(await digest(presented), expected);
}

/** Check the token before opening a session that could resume work. */
export function validateClientToken(token: string): void {
  if (token.length < MIN_TOKEN_LENGTH) throw new Error(`the client token must be at least ${MIN_TOKEN_LENGTH} characters long`);
}

/** The digest a presented token is compared by. The token itself is not kept. */
export function tokenDigest(token: string): Promise<Uint8Array> {
  validateClientToken(token);
  return digest(token);
}

export async function authorizedClient(request: Request, expected: Uint8Array): Promise<boolean> {
  const token = bearerToken(request.headers.get('authorization'));
  return token !== undefined && tokenMatches(token, expected);
}

/** The largest request body read. */
const MAX_BODY_BYTES = client.MAX_HTTP_BODY_BYTES;

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };

function status(error: client.ClientError): number {
  switch (error.kind) {
    case 'Unauthorized':
      return 401;
    case 'NotFound':
      return 404;
    case 'BadRequest':
      return 400;
    case 'TooSlow':
      return 503;
    case 'ServerError':
      return 500;
  }
}

function refuse(error: client.ClientError, extra: { readonly [name: string]: string } = {}): Response {
  return new Response(client.clientError.encode(error), { status: status(error), headers: { ...JSON_HEADERS, ...extra } });
}

function reply<T>(codec: Codec<T>, value: T): Response {
  return new Response(codec.encode(value), { status: 200, headers: JSON_HEADERS });
}

async function digest(text: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
}

/** Compares without stopping at the first difference. */
function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i += 1) difference |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return difference === 0;
}

function wholeNumber(url: URL, name: string): number | undefined {
  const text = url.searchParams.get(name);
  return text !== null && /^(0|[1-9][0-9]{0,15})$/.test(text) ? Number(text) : undefined;
}

function turnNumber(segment: string | undefined): number | undefined {
  return segment !== undefined && /^[1-9][0-9]{0,15}$/.test(segment) ? Number(segment) : undefined;
}

function conversationId(segment: string | undefined): string {
  try {
    return decodeURIComponent(segment ?? '');
  } catch {
    // Not a name any conversation has: the service answers that it is not found.
    return '';
  }
}

async function bodyText(request: Request): Promise<string | undefined> {
  if (request.body === null) return '';
  const reader = request.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let text = '';
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    size += chunk.value.length;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      return undefined;
    }
    try {
      text += decoder.decode(chunk.value, { stream: true });
    } catch {
      await reader.cancel();
      return undefined;
    }
  }
  try {
    return text + decoder.decode();
  } catch {
    return undefined;
  }
}

function eventStream(following: Following): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const step = await following.next();
      if (step.kind === 'Frame') {
        controller.enqueue(encoder.encode(`data: ${client.frame.encode(step.frame)}\n\n`));
        return;
      }
      if (step.error.kind === 'Some') controller.enqueue(encoder.encode(`event: error\ndata: ${client.clientError.encode(step.error.value)}\n\n`));
      controller.close();
    },
    cancel() {
      following.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'x-accel-buffering': 'no' },
  });
}

/**
 * The handler for every path under `CLIENT_API_PREFIX`. `token` is the secret every request
 * must present; it is compared by digest, in constant time.
 */
export async function clientHttpHandler(service: ClientService, token: string): Promise<(request: Request) => Promise<Response>> {
  const expected = await tokenDigest(token);

  return async (request) => {
    const url = new URL(request.url);
    if (!(await authorizedClient(request, expected))) {
      return refuse({ kind: 'Unauthorized', detail: 'this request needs "Authorization: Bearer <token>" with the token the server was started with' }, { 'www-authenticate': 'Bearer' });
    }
    if (!url.pathname.startsWith(CLIENT_API_PREFIX)) return refuse({ kind: 'NotFound', detail: `there is nothing at ${url.pathname}` });
    const segments = url.pathname.slice(CLIENT_API_PREFIX.length).split('/');
    const route = `${request.method} ${segments.map((segment, index) => ((segments[0] === 'conversations' || segments[0] === 'turns') && index === 1 ? '*' : segment)).join('/')}`;

    switch (route) {
      case 'GET session':
        return reply(client.sessionInfo, service.info());
      case 'GET conversations':
        return reply(client.conversationList, service.conversations());
      case 'GET graph':
        return reply(client.graph, service.graph());
      case 'GET conversations/*/events': {
        const from = wholeNumber(url, 'from');
        const limit = wholeNumber(url, 'limit');
        if (from === undefined || limit === undefined) return refuse({ kind: 'BadRequest', detail: '"from" and "limit" are both required, as whole numbers' });
        const page = service.page(conversationId(segments[1]), from, limit);
        return page.ok ? reply(client.eventPage, page.value) : refuse(page.error);
      }
      case 'GET conversations/*/follow': {
        const from = wholeNumber(url, 'from');
        if (from === undefined) return refuse({ kind: 'BadRequest', detail: '"from" is required, as a whole number' });
        const following = service.follow(conversationId(segments[1]), from);
        return following.ok ? eventStream(following.value) : refuse(following.error);
      }
      case 'GET conversations/*/files': {
        const path = url.searchParams.get('path');
        if (path === null) return refuse({ kind: 'BadRequest', detail: '"path" is required' });
        const listing = await service.files(conversationId(segments[1]), path);
        return listing.ok ? reply(client.workspaceListing, listing.value) : refuse(listing.error);
      }
      case 'GET conversations/*/file': {
        const path = url.searchParams.get('path');
        const offset = wholeNumber(url, 'offset');
        const length = wholeNumber(url, 'length');
        if (path === null || offset === undefined || length === undefined) return refuse({ kind: 'BadRequest', detail: '"path", "offset" and "length" are all required' });
        const piece = await service.file(conversationId(segments[1]), path, offset, length);
        return piece.ok ? reply(client.filePiece, piece.value) : refuse(piece.error);
      }
      case 'POST messages': {
        const text = await bodyText(request);
        if (text === undefined) return refuse({ kind: 'BadRequest', detail: `the body must be UTF-8 text of at most ${MAX_BODY_BYTES} bytes` });
        const parsed = parseJson(client.sendRequest, text);
        if (!parsed.ok) return refuse({ kind: 'BadRequest', detail: `the body does not parse at ${parsed.error.path}: expected ${parsed.error.expected}, found ${parsed.error.found}` });
        const traceparent = request.headers.get('traceparent');
        const sent = service.send(parsed.value.trace.kind === 'None' && traceparent !== null ? { ...parsed.value, trace: some(traceparent) } : parsed.value);
        return sent.ok ? new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } }) : refuse(sent.error);
      }
      case 'POST stop':
        service.stop();
        return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });
      case 'GET records':
        return reply(client.recordList, service.records());
      case 'POST records': {
        const text = await bodyText(request);
        if (text === undefined) return refuse({ kind: 'BadRequest', detail: `the body must be UTF-8 text of at most ${MAX_BODY_BYTES} bytes` });
        const parsed = parseJson(client.recordRequest, text);
        if (!parsed.ok) return refuse({ kind: 'BadRequest', detail: `the body does not parse at ${parsed.error.path}: expected ${parsed.error.expected}, found ${parsed.error.found}` });
        const kept = service.record(parsed.value);
        return kept.ok ? reply(client.recordReceipt, kept.value) : refuse(kept.error);
      }
      case 'POST signals': {
        const text = await bodyText(request);
        if (text === undefined) return refuse({ kind: 'BadRequest', detail: `the body must be UTF-8 text of at most ${MAX_BODY_BYTES} bytes` });
        const parsed = parseJson(client.signalQuery, text);
        if (!parsed.ok) return refuse({ kind: 'BadRequest', detail: `the body does not parse at ${parsed.error.path}: expected ${parsed.error.expected}, found ${parsed.error.found}` });
        const read = await service.signals(parsed.value);
        return read.ok ? reply(client.signalList, read.value) : refuse(read.error);
      }
      case 'GET signals/source':
        return reply(client.signalSource, service.signalSource());
      case 'GET decisions':
        return reply(client.decisionsView, service.decisions());
      case 'POST decisions': {
        const text = await bodyText(request);
        if (text === undefined) return refuse({ kind: 'BadRequest', detail: `the body must be UTF-8 text of at most ${MAX_BODY_BYTES} bytes` });
        const parsed = parseJson(client.decisionChange, text);
        if (!parsed.ok) return refuse({ kind: 'BadRequest', detail: `the body does not parse at ${parsed.error.path}: expected ${parsed.error.expected}, found ${parsed.error.found}` });
        const changed = service.changeDecisions(parsed.value);
        return changed.ok ? reply(client.decisionsView, changed.value) : refuse(changed.error);
      }
      case 'GET conversations/*/agent': {
        const info = service.agent(conversationId(segments[1]));
        return info.ok ? reply(client.agentInfo, info.value) : refuse(info.error);
      }
      case 'GET conversations/*/layer': {
        const layer = await service.layer(conversationId(segments[1]));
        return layer.ok ? reply(client.layerDiff, layer.value) : refuse(layer.error);
      }
      case 'POST conversations/*/messages': {
        const text = await bodyText(request);
        if (text === undefined) return refuse({ kind: 'BadRequest', detail: `the body must be UTF-8 text of at most ${MAX_BODY_BYTES} bytes` });
        const parsed = parseJson(client.sendRequest, text);
        if (!parsed.ok) return refuse({ kind: 'BadRequest', detail: `the body does not parse at ${parsed.error.path}: expected ${parsed.error.expected}, found ${parsed.error.found}` });
        const traceparent = request.headers.get('traceparent');
        const sent = service.sendTo(conversationId(segments[1]), parsed.value.trace.kind === 'None' && traceparent !== null ? { ...parsed.value, trace: some(traceparent) } : parsed.value);
        return sent.ok ? new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } }) : refuse(sent.error);
      }
      case 'POST conversations/*/cancel': {
        const cancelled = service.cancel(conversationId(segments[1]));
        return cancelled.ok ? new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } }) : refuse(cancelled.error);
      }
      case 'GET turns':
        return reply(client.turnList, await service.turns());
      case 'GET turns/*/diff': {
        const turn = turnNumber(segments[1]);
        if (turn === undefined) return refuse({ kind: 'BadRequest', detail: 'a turn is a whole number, 1 or more' });
        const diff = await service.turnDiff(turn);
        return diff.ok ? reply(client.turnDiff, diff.value) : refuse(diff.error);
      }
      case 'POST turns/*/rewind': {
        const turn = turnNumber(segments[1]);
        if (turn === undefined) return refuse({ kind: 'BadRequest', detail: 'a turn is a whole number, 1 or more' });
        const rewound = await service.rewind(turn);
        return rewound.ok ? reply(client.rewound, { turn: rewound.value }) : refuse(rewound.error);
      }
      case 'GET commands':
        return reply(client.commandList, await service.commands());
      case 'POST commands': {
        const text = await bodyText(request);
        if (text === undefined) return refuse({ kind: 'BadRequest', detail: `the body must be UTF-8 text of at most ${MAX_BODY_BYTES} bytes` });
        const parsed = parseJson(client.commandRequest, text);
        if (!parsed.ok) return refuse({ kind: 'BadRequest', detail: `the body does not parse at ${parsed.error.path}: expected ${parsed.error.expected}, found ${parsed.error.found}` });
        const traceparent = request.headers.get('traceparent');
        const sent = await service.command(parsed.value.trace.kind === 'None' && traceparent !== null ? { ...parsed.value, trace: some(traceparent) } : parsed.value);
        return sent.ok ? reply(client.commandSent, sent.value) : refuse(sent.error);
      }
      case 'POST terminal': {
        const text = await bodyText(request);
        if (text === undefined) return refuse({ kind: 'BadRequest', detail: `the body must be UTF-8 text of at most ${MAX_BODY_BYTES} bytes` });
        const parsed = parseJson(client.terminalRequest, text);
        if (!parsed.ok) return refuse({ kind: 'BadRequest', detail: `the body does not parse at ${parsed.error.path}: expected ${parsed.error.expected}, found ${parsed.error.found}` });
        const answered = await service.terminal(parsed.value);
        return answered.ok ? reply(client.terminalAnswer, answered.value) : refuse(answered.error);
      }
      default:
        return refuse({ kind: 'NotFound', detail: `there is nothing at ${request.method} ${url.pathname}` });
    }
  };
}
