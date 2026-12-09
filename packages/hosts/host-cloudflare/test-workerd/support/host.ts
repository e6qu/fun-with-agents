// What the Cloudflare end-to-end tests share: the host built with the scripted
// agent entry and numpy built in, run in local workerd with a server on this
// machine standing in for the internet, and a client of the protocol (21.4)
// over the WebSocket the agent object accepts.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { none } from '@fwa/core';
import { DEFAULT_EXAMPLE, exampleConfig } from '@fwa/evals';
import type { ClientCall, ClientReply } from '@fwa/host-browser/messages';
import { sessionTicket } from '../../src/agent/session-ticket.ts';
import { AGENT_FLAGS, buildHost } from '../../src/bundle/build.ts';
import type { BuiltHost } from '../../src/bundle/build.ts';
import { scratchDirectory, serve } from '../../src/bundle/workerd.ts';
import type { Running } from '../../src/bundle/workerd.ts';
import { workerdConfig } from '../../src/bundle/workerd-config.ts';
import { CLOUDFLARE_MAX_IMAGE_BYTES } from '../../src/agent/stored-values.ts';

export const WHEEL_BASE = 'https://cdn.jsdelivr.net/pyodide/v314.0.8/full/';
export const NUMPY_WHEEL = 'numpy-2.4.6-cp314-cp314-pyemscripten_2026_0_wasm32.whl';
export const SCIPY_WHEEL = 'scipy-1.18.0-cp314-cp314-pyemscripten_2026_0_wasm32.whl';
export const WHEEL_CACHE = process.env['FWA_PYODIDE_WHEEL_CACHE'] ?? '/opt/toolchains/pyodide-cache/v314.0.8';

export function cachedWheel(name: string): Uint8Array {
  const file = join(WHEEL_CACHE, name);
  if (!existsSync(file)) throw new Error(`The wheel cache is missing ${name}. Fetch it with: bash scripts/fetch-test-wheels.sh`);
  return readFileSync(file);
}

/**
 * The example configuration with the tools this host has, every tool but
 * `run_command` (7.1), and the largest image limit its storage takes (PJ3).
 */
export function cloudflareConfig(): string {
  const text = exampleConfig({ ...DEFAULT_EXAMPLE, tools: DEFAULT_EXAMPLE.tools.filter((tool) => tool !== 'run_command') });
  const config = JSON.parse(text) as { images: { maxBytes: number } };
  config.images.maxBytes = CLOUDFLARE_MAX_IMAGE_BYTES;
  return JSON.stringify(config, null, 2);
}

const EGRESS_TOKEN = 'a-token-for-the-egress-worker-of-these-tests-only';
/** The token clients present to the agent's Worker, as their first message. */
export const CLIENT_TOKEN = 'a-client-token-for-these-tests-only-0123456789';
export const KEY = 'sk-test-not-a-real-key';

/** One answer of the stand-in for Anthropic's Messages API, streamed as the vendor streams it. */
export type VendorReply = { readonly text: string } | { readonly tool: string; readonly input: unknown };

export interface Upstream {
  /** Every request that reached the stand-in for the internet, as method and address. */
  readonly asked: string[];
  /** The credential headers of every request to a model vendor's API. */
  readonly credentials: string[];
  /**
   * What the vendor answers its next requests with, one each, in order. A
   * request with none left, or without the key, is refused as a wrong key is.
   */
  readonly vendor: VendorReply[];
  /** The body of every request to the vendor, as JSON. */
  readonly vendorRequests: unknown[];
  readonly address: string;
  readonly close: () => Promise<void>;
}

/**
 * An address of the wheel server that answers slowly: the first request to it
 * is never answered, so a test can kill the runtime while a call waits on it.
 * Every later one is answered at once.
 */
export const SLOW_URL = `${WHEEL_BASE}slow.txt`;

/** A server on this machine in place of the internet. It knows the wheel server and nothing else. */
/** A reply as the Messages API streams it (server-sent events), naming the model asked for. */
function vendorStream(model: string, reply: VendorReply, index: number): string {
  const blocks =
    'text' in reply
      ? [
          { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: reply.text } },
          { type: 'content_block_stop', index: 0 },
          { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } },
        ]
      : [
          { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: `toolu_standin_${index}`, name: reply.tool, input: {} } },
          { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(reply.input) } },
          { type: 'content_block_stop', index: 0 },
          { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 2 } },
        ];
  const events = [
    { type: 'message_start', message: { id: `msg_standin_${index}`, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } },
    ...blocks,
    { type: 'message_stop' },
  ];
  return events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
}

async function startUpstream(): Promise<Upstream> {
  const asked: string[] = [];
  const credentials: string[] = [];
  const vendor: VendorReply[] = [];
  const vendorRequests: unknown[] = [];
  let slowAsked = 0;
  const server: Server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const url = `https://${request.headers.host ?? ''}${request.url ?? ''}`;
    asked.push(`${request.method ?? ''} ${url}`);
    if (url.startsWith('https://api.anthropic.com/')) {
      credentials.push(`authorization: ${String(request.headers['authorization'])}; x-api-key: ${String(request.headers['x-api-key'])}`);
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { model?: unknown };
        vendorRequests.push(body);
        const reply = vendor.shift();
        if (url !== 'https://api.anthropic.com/v1/messages' || request.headers['authorization'] !== `Bearer ${KEY}` || reply === undefined) {
          response.writeHead(401, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'the stand-in refuses this key' } }));
          return;
        }
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.end(vendorStream(typeof body.model === 'string' ? body.model : 'unknown', reply, vendorRequests.length));
      });
      return;
    }
    if (url === SLOW_URL) {
      slowAsked += 1;
      if (slowAsked > 1) response.end('the slow answer');
      return;
    }
    if (url.startsWith(WHEEL_BASE)) {
      const name = url.slice(WHEEL_BASE.length);
      if (name === NUMPY_WHEEL || name === SCIPY_WHEEL) {
        response.writeHead(200, { 'content-type': 'application/zip' });
        response.end(cachedWheel(name));
        return;
      }
    }
    response.writeHead(404);
    response.end('not found');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    asked,
    credentials,
    vendor,
    vendorRequests,
    address: `127.0.0.1:${port}`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

export interface Host {
  readonly origin: () => string;
  readonly upstream: Upstream;
  readonly built: BuiltHost;
  readonly directory: string;
  /** Kills the whole runtime, the agent object and its facet with it, as a crash would (K1). */
  readonly kill: () => Promise<void>;
  /** Starts the runtime again on the same disk. */
  readonly restart: () => Promise<void>;
  readonly errors: () => string;
  readonly close: () => Promise<void>;
}

/** The scripted model (O6), or the shipped entry with the vendors' SDKs. */
export type AgentEntry = 'scripted' | 'sdk';

/** Starts the host in local workerd, with `configText` as both Workers' configuration: `cloudflareConfig()` unless a test needs another. */
export async function startHost(name: string, agent: AgentEntry, configText: string = cloudflareConfig()): Promise<Host> {
  const scratch = scratchDirectory(`cloudflare-${name}`);
  const upstream = await startUpstream();
  try {
    return await startOn(scratch, upstream, agent, configText);
  } catch (cause) {
    await upstream.close();
    scratch.remove();
    throw cause;
  }
}

async function startOn(scratch: { readonly path: string; readonly remove: () => void }, upstream: Upstream, agent: AgentEntry, configText: string): Promise<Host> {
  const out = join(scratch.path, 'host');
  const built = await buildHost({
    out,
    agentEntry: fileURLToPath(agent === 'scripted' ? new URL('../workers/scripted-agent.ts', import.meta.url) : new URL('../../src/agent/agent-entry.ts', import.meta.url)),
    agentFlags: AGENT_FLAGS,
    pythonPackages: ['numpy'],
    wheels: WHEEL_CACHE,
    followQueue: 1000,
    commit: none,
    minify: false,
  });
  mkdirSync(join(out, 'objects'));
  const config = workerdConfig({
    built,
    agentFlags: AGENT_FLAGS,
    configText,
    egressToken: EGRESS_TOKEN,
    clientToken: CLIENT_TOKEN,
    secrets: { ANTHROPIC_API_KEY: KEY, OPENAI_API_KEY: KEY },
    maxRequestBytes: 4_000_000,
    maxConcurrent: 8,
    upstream: { kind: 'Local', address: upstream.address },
    objects: 'objects',
  });
  writeFileSync(join(out, 'config.capnp'), config);
  let running: Running = await serve(out, config, ['http']);
  return {
    origin: () => running.origins['http'] ?? '',
    upstream,
    built,
    directory: out,
    kill: () => running.kill(),
    restart: async () => {
      running = await serve(out, config, ['http']);
    },
    errors: () => running.errors(),
    close: async () => {
      await running.kill();
      await upstream.close();
      scratch.remove();
    },
  };
}

/** One event of the main conversation, as the protocol's wire encoding has it. */
export type LoggedEvent = { readonly kind: string; readonly seq: number } & { readonly [field: string]: unknown };

/** The path of a session's socket, with its ticket made with the client token: what the Worker routes to the session's object. */
export async function connectPath(session: string): Promise<string> {
  return `/sessions/${session}/connect?ticket=${await sessionTicket(CLIENT_TOKEN, session)}`;
}

/** A WebSocket to a session, open and with nothing sent on it. */
export async function openSocket(origin: string, session: string): Promise<WebSocket> {
  const socket = new WebSocket(`${origin.replace(/^http/, 'ws')}${await connectPath(session)}`);
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => resolve());
    socket.addEventListener('error', () => reject(new Error(`could not connect to the session ${session}`)));
  });
  return socket;
}

/** A client of one session, over the WebSocket the agent object accepts. */
export class SessionClient {
  private readonly socket: WebSocket;
  private readonly waiting = new Map<number, (reply: ClientReply) => void>();
  /** What each follow has received after its first answer: frames, and its end. */
  private readonly followed = new Map<number, ClientReply[]>();
  private nextId = 1;

  private constructor(socket: WebSocket) {
    this.socket = socket;
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data)) as { id: number; reply: ClientReply };
      const received = this.followed.get(message.id);
      if (received !== undefined && (message.reply.kind === 'Frame' || message.reply.kind === 'FollowEnded')) {
        received.push(message.reply);
        return;
      }
      const resolve = this.waiting.get(message.id);
      if (resolve === undefined) return;
      this.waiting.delete(message.id);
      resolve(message.reply);
    });
  }

  /** Connects, and presents the token as the first message (21.4). */
  static async connect(origin: string, session: string, token = CLIENT_TOKEN): Promise<SessionClient> {
    const socket = await openSocket(origin, session);
    socket.send(JSON.stringify({ kind: 'Hello', token }));
    return new SessionClient(socket);
  }

  call(call: ClientCall): Promise<ClientReply> {
    const id = this.nextId++;
    return new Promise((resolve) => {
      this.waiting.set(id, resolve);
      this.socket.send(JSON.stringify({ id, call }));
    });
  }

  /** Sends a call that is not answered: credit for a follow, or its end. */
  post(call: ClientCall): void {
    this.socket.send(JSON.stringify({ id: this.nextId++, call }));
  }

  private async ok(call: ClientCall): Promise<string> {
    const reply = await this.call(call);
    if (reply.kind !== 'Ok') throw new Error(`${call.kind} was answered ${JSON.stringify(reply)}`);
    return reply.body;
  }

  /** Follows a conversation from `from`. What arrives is in the list returned, as it arrives. */
  async follow(conversation: string, from: number, credit: number): Promise<{ readonly id: number; readonly received: ClientReply[] }> {
    const id = this.nextId;
    const received: ClientReply[] = [];
    this.followed.set(id, received);
    const answer = await this.call({ kind: 'Follow', conversation, from, credit });
    if (answer.kind !== 'Ok') throw new Error(`the follow was answered ${JSON.stringify(answer)}`);
    return { id, received };
  }

  async main(): Promise<string> {
    return (JSON.parse(await this.ok({ kind: 'Session' })) as { main: string }).main;
  }

  async send(text: string): Promise<void> {
    await this.sendWithImages(text, []);
  }

  /** Sends a message with image files, as their bytes in base64 (PJ3). */
  async sendWithImages(text: string, images: readonly Uint8Array[]): Promise<void> {
    await this.ok({ kind: 'Send', body: JSON.stringify({ text, images: images.map((image) => Buffer.from(image).toString('base64')), priority: 'Next' }) });
  }

  /** Every event of the main conversation so far. */
  async log(): Promise<LoggedEvent[]> {
    const info = JSON.parse(await this.ok({ kind: 'Session' })) as { main: string };
    const events: LoggedEvent[] = [];
    for (;;) {
      const page = JSON.parse(await this.ok({ kind: 'Page', conversation: info.main, from: events.length, limit: 500 })) as { events: { event: LoggedEvent }[]; end: number };
      events.push(...page.events.map((entry) => entry.event));
      if (events.length >= page.end || page.events.length === 0) return events;
    }
  }

  /** Waits until the log satisfies `done`. Fails loudly, with the kinds of the events there are. */
  async logWhen(what: string, done: (log: readonly LoggedEvent[]) => boolean, timeoutMs: number): Promise<LoggedEvent[]> {
    const started = Date.now();
    for (;;) {
      const log = await this.log();
      if (done(log)) return log;
      if (Date.now() - started > timeoutMs) throw new Error(`${what} did not happen within ${timeoutMs} ms; the log holds: ${log.map((event) => event.kind).join(' ')}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  /** Waits until the main agent has stopped `turns` times. */
  settled(turns: number, timeoutMs: number): Promise<LoggedEvent[]> {
    return this.logWhen(`stop number ${turns}`, (log) => log.filter((event) => event.kind === 'stopped').length >= turns, timeoutMs);
  }

  close(): void {
    this.socket.close();
  }
}

/** The reasons the main agent stopped, in order. */
export function stops(log: readonly LoggedEvent[]): string[] {
  return log.filter((event) => event.kind === 'stopped').map((event) => (event['reason'] as { kind: string }).kind);
}
