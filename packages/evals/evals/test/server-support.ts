// A session served as `fwa serve` serves it (21.4), on a port the system
// picks, for the server's tests on Node and on Deno. And a WebSocket client
// written against the socket, for the tests that must send what a browser
// would never send or stop reading as a slow client does.

import { createHash, randomBytes } from 'node:crypto';
import { connect } from 'node:net';
import process from 'node:process';
import type { Socket } from 'node:net';
import { none } from '@fwa/core';
import { client, parseJson } from '@fwa/codec';
import { ClientService, NoticeFanout, clientChannelHandler, clientHttpHandler, observer } from '@fwa/runtime';
import type { ModelProvider } from '@fwa/ports';
import { parseSessionConfig } from '@fwa/host-node/assemble';
import { hostUnderTest } from '@fwa/host-node/testing';
import { SessionsHome, openNodeSession, startServer, stderrTelemetry, webClientAssets } from '@fwa/host-node';
import type { NodeSession, RunningServer } from '@fwa/host-node';
import type { NamedSandbox } from '@fwa/host-node/sandbox';
import type { Option } from '@fwa/core';
import { DEFAULT_EXAMPLE, exampleConfig } from '../src/index.ts';
import { offline, tempDirectory } from './support.ts';

export const TOKEN = 'a-token-for-tests-that-is-long-enough-0123456789';

export interface Served {
  readonly opened: NodeSession;
  readonly server: RunningServer;
  readonly service: ClientService;
  readonly fanout: NoticeFanout;
  readonly base: string;
  /** The address of the WebSocket. */
  readonly channel: string;
  readonly close: () => Promise<void>;
}

export interface ServeOptions {
  readonly followQueueLimit: number;
  readonly helloDeadlineMs: number;
  readonly maxWaiting: number;
}

export async function serve(
  name: string,
  provider: ModelProvider,
  options: ServeOptions = { followQueueLimit: 10_000, helloDeadlineMs: 10_000, maxWaiting: 16 },
  configText: string = exampleConfig(DEFAULT_EXAMPLE),
): Promise<Served> {
  const fanout = new NoticeFanout();
  const opened = await openNodeSession({
    host: hostUnderTest(),
    directory: tempDirectory(name),
    session: 'test',
    configText,
    environment: {},
    fetch: offline,
    providers: [provider],
    // Warnings and errors, such as a request that failed with a 500, are shown as the diagnostics before them were.
    telemetry: stderrTelemetry((text) => process.stderr.write(text), false),
    evaluation: none,
    notify: fanout.publish,
  });
  const service = new ClientService(opened.session, fanout, { followQueueLimit: options.followQueueLimit, sandbox: { kind: 'Own' }, signals: { kind: 'Files' } });
  const server = await startServer({
    host: '127.0.0.1',
    port: 0,
    api: await clientHttpHandler(service, TOKEN),
    channel: await clientChannelHandler(service, TOKEN, { helloDeadlineMs: options.helloDeadlineMs, maxWaiting: options.maxWaiting, log: opened.signals.observer('server') }),
    assets: webClientAssets(),
    log: opened.signals.observer('server'),
    maxConnections: opened.config.server.maxConnections,
  });
  return {
    opened,
    server,
    service,
    fanout,
    base: `http://127.0.0.1:${server.port}`,
    channel: `ws://127.0.0.1:${server.port}/v${client.CLIENT_PROTOCOL_VERSION}/channel`,
    close: async () => {
      await server.close();
      await opened.workspace.terminate();
    },
  };
}

export interface ServedHome {
  readonly home: SessionsHome;
  readonly server: RunningServer;
  readonly base: string;
  /** The directory of sessions. */
  readonly directory: string;
  readonly close: () => Promise<void>;
}

/**
 * A server of many sessions, as `fwa serve --sessions` serves it (design 32.6), each session answered by
 * `provider`. Workspaces are offered when `sandboxes` is given; making and starting one are the test's.
 */
export async function serveHome(
  name: string,
  provider: ModelProvider,
  workspaces: { readonly sandboxes: Option<string>; readonly make: (sandbox: NamedSandbox) => Promise<void>; readonly start: (sandbox: NamedSandbox) => Promise<void> } = {
    sandboxes: none,
    make: () => Promise.reject(new Error('no workspaces here')),
    start: () => Promise.reject(new Error('no workspaces here')),
  },
  configText: string = exampleConfig(DEFAULT_EXAMPLE),
): Promise<ServedHome> {
  const directory = tempDirectory(name);
  const log = stderrTelemetry((text) => process.stderr.write(text), false);
  const serverLog = observer(log, 'server', () => Date.now());
  const home = new SessionsHome({
    sessions: directory,
    sandboxes: workspaces.sandboxes,
    token: TOKEN,
    followQueue: 10_000,
    log: serverLog,
    openSession: (sessionDirectory, sandbox, notify) => {
      if (sandbox.kind === 'Some') return Promise.reject(new Error('the tests open no session in a workspace'));
      return openNodeSession({ host: hostUnderTest(), directory: sessionDirectory, session: 'test', configText, environment: {}, fetch: offline, providers: [provider], telemetry: log, evaluation: none, notify });
    },
    makeWorkspace: workspaces.make,
    startWorkspace: workspaces.start,
  });
  const server = await startServer({
    host: '127.0.0.1',
    port: 0,
    api: (request) => home.handle(request),
    channel: (carrier) => {
      carrier.close({ kind: 'PolicyViolation', reason: 'no session here' });
      return { receive: () => undefined, closed: () => undefined };
    },
    sessions: { api: (session, request) => home.api(session, request), channel: (session, carrier) => home.channel(session, carrier) },
    assets: webClientAssets({ home: true }),
    log: serverLog,
    maxConnections: parseSessionConfig(configText).server.maxConnections,
  });
  return {
    home,
    server,
    base: `http://127.0.0.1:${server.port}`,
    directory,
    close: async () => {
      await server.close();
      await home.close();
    },
  };
}

// --- a WebSocket client over a plain socket ------------------------------------------------------------

/** What the server sent, frame by frame. */
export type ServerFrame =
  | { readonly kind: 'Text'; readonly text: string }
  | { readonly kind: 'Pong'; readonly payload: Uint8Array }
  | { readonly kind: 'Close'; readonly code: number; readonly reason: string }
  | { readonly kind: 'Other'; readonly opcode: number };

export interface RawSocket {
  readonly socket: Socket;
  /** The key the client sent; the server's answer must prove it read it (RFC 6455, 4.2.2). */
  readonly key: string;
  /** The status line and headers of the server's answer to the upgrade. */
  readonly response: string;
  /** Sends one frame, masked as a client must unless `masked` is false. */
  readonly frame: (opcode: number, payload: Uint8Array, options?: { readonly fin?: boolean; readonly masked?: boolean; readonly reserved?: boolean }) => void;
  readonly text: (text: string) => void;
  /** The next frame from the server, waiting for it. Fails when the connection ends first. */
  readonly next: () => Promise<ServerFrame>;
  /** Resolves when the server has closed the connection. */
  readonly ended: Promise<void>;
}

function encodeClientFrame(opcode: number, payload: Uint8Array, fin: boolean, masked: boolean, reserved: boolean): Uint8Array {
  const length = payload.length;
  const header = length < 126 ? 2 : length < 0x10000 ? 4 : 10;
  const mask = masked ? randomBytes(4) : new Uint8Array(0);
  const out = new Uint8Array(header + mask.length + length);
  out[0] = (fin ? 0x80 : 0) | (reserved ? 0x40 : 0) | opcode;
  if (length < 126) out[1] = length;
  else if (length < 0x10000) {
    out[1] = 126;
    out[2] = length >> 8;
    out[3] = length & 0xff;
  } else {
    out[1] = 127;
    new DataView(out.buffer).setBigUint64(2, BigInt(length));
  }
  if (masked) out[1] = (out[1] ?? 0) | 0x80;
  out.set(mask, header);
  for (let index = 0; index < length; index += 1) out[header + mask.length + index] = (payload[index] ?? 0) ^ (masked ? (mask[index & 3] ?? 0) : 0);
  return out;
}

/** Opens a WebSocket to `url` by hand. `paused` leaves the socket unread until the test resumes it. */
export function rawWebSocket(url: string, paused = false): Promise<RawSocket> {
  const target = new URL(url);
  const key = randomBytes(16).toString('base64');
  const socket = connect(Number(target.port), target.hostname);
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    let response: string | undefined;
    const frames: ServerFrame[] = [];
    const waiting: ((frame: ServerFrame | undefined) => void)[] = [];
    let closed = false;
    let endedResolve: () => void = () => undefined;
    const ended = new Promise<void>((done) => {
      endedResolve = done;
    });
    const deliver = (frame: ServerFrame): void => {
      const taker = waiting.shift();
      if (taker !== undefined) taker(frame);
      else frames.push(frame);
    };
    const parse = (): void => {
      for (;;) {
        if (buffer.length < 2) return;
        const first = buffer[0] ?? 0;
        let length = (buffer[1] ?? 0) & 0x7f;
        let header = 2;
        if (length === 126) {
          if (buffer.length < 4) return;
          length = buffer.readUInt16BE(2);
          header = 4;
        } else if (length === 127) {
          if (buffer.length < 10) return;
          length = Number(buffer.readBigUInt64BE(2));
          header = 10;
        }
        if (buffer.length < header + length) return;
        const payload = buffer.subarray(header, header + length);
        buffer = buffer.subarray(header + length);
        const opcode = first & 0x0f;
        if (opcode === 0x1) deliver({ kind: 'Text', text: payload.toString('utf8') });
        else if (opcode === 0xa) deliver({ kind: 'Pong', payload: new Uint8Array(payload) });
        else if (opcode === 0x8) deliver({ kind: 'Close', code: payload.length >= 2 ? payload.readUInt16BE(0) : 1005, reason: payload.subarray(2).toString('utf8') });
        else deliver({ kind: 'Other', opcode });
      }
    };
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (response === undefined) {
        const end = buffer.indexOf('\r\n\r\n');
        if (end === -1) return;
        response = buffer.subarray(0, end).toString('latin1');
        buffer = buffer.subarray(end + 4);
        const frame = (opcode: number, payload: Uint8Array, options: { readonly fin?: boolean; readonly masked?: boolean; readonly reserved?: boolean } = {}): void => {
          socket.write(encodeClientFrame(opcode, payload, options.fin ?? true, options.masked ?? true, options.reserved ?? false));
        };
        resolve({
          socket,
          key,
          response,
          frame,
          text: (text) => frame(0x1, new TextEncoder().encode(text)),
          next: () => {
            const ready = frames.shift();
            if (ready !== undefined) return Promise.resolve(ready);
            if (closed) return Promise.reject(new Error('the connection ended'));
            return new Promise((taken, failed) => {
              waiting.push((frame) => (frame === undefined ? failed(new Error('the connection ended')) : taken(frame)));
            });
          },
          ended,
        });
        if (paused) socket.pause();
      }
      parse();
    });
    socket.on('error', reject);
    socket.on('close', () => {
      closed = true;
      for (const taker of waiting.splice(0)) taker(undefined);
      endedResolve();
    });
    socket.write(
      `GET ${target.pathname} HTTP/1.1\r\nHost: ${target.host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
    );
  });
}

/** The accept value the server must answer `key` with. */
export function acceptFor(key: string): string {
  return createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
}

/** Parses one text frame from the server as a channel reply. */
export function channelReply(frame: ServerFrame): client.ChannelReply {
  if (frame.kind !== 'Text') throw new Error(`expected a text frame, received ${frame.kind}`);
  const parsed = parseJson(client.channelReply, frame.text);
  if (!parsed.ok) throw new Error(`a reply does not parse at ${parsed.error.path}: ${frame.text.slice(0, 200)}`);
  return parsed.value;
}

// --- the channel through the runtime's own WebSocket client ------------------------------------------

/** A channel opened as a browser opens one, with every reply kept until a test takes it. */
export interface Channel {
  readonly socket: WebSocket;
  readonly send: (call: client.ChannelCall) => void;
  /** The first reply, in order of arrival, that `wanted` accepts. Waits for one. */
  readonly take: (wanted: (reply: client.ChannelReply) => boolean) => Promise<client.ChannelReply>;
  /** Replies received and not yet taken. */
  readonly held: () => readonly client.ChannelReply[];
  /** The close code and reason, once the connection has ended. */
  readonly closed: Promise<{ readonly code: number; readonly reason: string }>;
}

export function openChannel(url: string): Promise<Channel> {
  const socket = new WebSocket(url);
  const held: client.ChannelReply[] = [];
  const takers: { readonly wanted: (reply: client.ChannelReply) => boolean; readonly take: (reply: client.ChannelReply) => void }[] = [];
  const closed = new Promise<{ readonly code: number; readonly reason: string }>((resolve) => {
    socket.addEventListener('close', (event) => resolve({ code: event.code, reason: event.reason }));
  });
  socket.addEventListener('message', (event) => {
    if (typeof event.data !== 'string') throw new Error('the server sent a binary message');
    const parsed = parseJson(client.channelReply, event.data);
    if (!parsed.ok) throw new Error(`a reply does not parse at ${parsed.error.path}`);
    const at = takers.findIndex((taker) => taker.wanted(parsed.value));
    const taker = at === -1 ? undefined : takers.splice(at, 1)[0];
    if (taker !== undefined) taker.take(parsed.value);
    else held.push(parsed.value);
  });
  return new Promise((resolve, reject) => {
    socket.addEventListener('error', () => reject(new Error(`no WebSocket at ${url}`)), { once: true });
    socket.addEventListener(
      'open',
      () =>
        resolve({
          socket,
          send: (call) => socket.send(client.channelCall.encode(call)),
          take: (wanted) => {
            const at = held.findIndex(wanted);
            const found = at === -1 ? undefined : held.splice(at, 1)[0];
            if (found !== undefined) return Promise.resolve(found);
            return new Promise((take, fail) => {
              takers.push({ wanted, take });
              void closed.then((end) => fail(new Error(`the channel closed (${end.code} ${end.reason}) while a reply was awaited`)));
            });
          },
          held: () => [...held],
          closed,
        }),
      { once: true },
    );
  });
}

/** A channel that has presented the token and been welcomed. */
export async function welcomedChannel(url: string): Promise<{ readonly channel: Channel; readonly info: client.SessionInfo }> {
  const channel = await openChannel(url);
  channel.send({ kind: 'Hello', token: TOKEN });
  const welcome = await channel.take((reply) => reply.kind === 'Welcome' || reply.kind === 'Refused');
  if (welcome.kind !== 'Welcome') throw new Error(`the channel was not welcomed: ${JSON.stringify(welcome)}`);
  return { channel, info: welcome.info };
}

/** The answer to the call with `id`, or the refusal. */
export function answerTo(channel: Channel, id: number): Promise<client.ChannelReply> {
  return channel.take((reply) => (reply.kind === 'Answer' || reply.kind === 'Refused') && reply.id === id);
}
