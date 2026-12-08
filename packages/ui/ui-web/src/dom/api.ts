// The web client's side of the client protocol (design 21.4) over HTTP:
// requests with the token in a header, answers parsed by the same codecs the
// server encodes with, and followed conversations read as server-sent events.
// The page a server sends uses the WebSocket (`channel-api.ts`); this is the
// same protocol for a client that cannot open one.

import { err, none, ok } from '@fwa/core';
import type { ActorId, DirectoryState, Priority, Result } from '@fwa/core';
import { client, parseJson } from '@fwa/codec';
import type { Codec } from '@fwa/codec';
import { sseFeed } from '../pure/sse.ts';
import { describeSize } from '../pure/files.ts';

/** The HTTP routes are under the protocol's version. */
const PREFIX = `/v${client.CLIENT_PROTOCOL_VERSION}/`;

/** A request the server refused, or an answer that is not what the protocol says. */
export class ApiError extends Error {
  readonly refusal: client.ClientError['kind'] | 'Protocol';

  constructor(refusal: client.ClientError['kind'] | 'Protocol', detail: string) {
    super(detail);
    this.refusal = refusal;
  }
}

export type FollowEnd =
  /** The caller's signal ended it. */
  | { readonly kind: 'Aborted' }
  /** The stream ended or broke; following again from the last event continues it (A4). */
  | { readonly kind: 'Lost'; readonly detail: string };

/** The session as the views reach it, on whatever carries the client protocol. */
export interface ClientApi {
  readonly session: () => Promise<client.SessionInfo>;
  readonly graph: () => Promise<DirectoryState>;
  readonly page: (conversation: ActorId, from: number, limit: number) => Promise<client.EventPage>;
  /** Sends a user message with the images attached to it (PJ3), as their bytes. */
  readonly send: (text: string, images: readonly Uint8Array[], priority: Priority) => Promise<void>;
  /**
   * Whether a message of this text and these images is small enough for what
   * carries it, and why not when it is not. `send` refuses one that is not.
   */
  readonly fits: (text: string, images: readonly Uint8Array[]) => Result<null, string>;
  readonly stop: () => Promise<void>;
  /**
   * Follows `conversation` from sequence number `from`, handing each frame to
   * `onFrame` in order, until `signal` aborts or the stream is lost. A refusal
   * is thrown.
   */
  readonly follow: (conversation: ActorId, from: number, onFrame: (frame: client.Frame) => void, signal: AbortSignal) => Promise<FollowEnd>;
  /** One directory of the layer the agent of `conversation` works in now. Read-only. */
  readonly files: (conversation: ActorId, path: string) => Promise<client.WorkspaceListing>;
  /** Up to `length` bytes of one file of that layer, from `offset`. Read-only. */
  readonly file: (conversation: ActorId, path: string, offset: number, length: number) => Promise<client.FilePiece>;
  /** The user's commands, the prompt templates (30.2). */
  readonly commands: () => Promise<client.CommandList>;
  /** Runs `/name args`: the template, expanded, is sent as a user message. An unknown command is refused with the list. */
  readonly command: (line: string, priority: Priority) => Promise<client.CommandSent>;
  /** What one agent or workflow is, with what may be done to it now (32.3). */
  readonly agent: (conversation: ActorId) => Promise<client.AgentInfo>;
  /** An agent's layer against its base, as a diff (32.3). */
  readonly layer: (conversation: ActorId) => Promise<client.LayerDiff>;
  /** A message to one agent (32.3). Refused, with the reason, when that agent takes none now. */
  readonly sendTo: (conversation: ActorId, text: string, priority: Priority) => Promise<void>;
  /** Stops an agent, or cancels a workflow (32.3). Refused, with the reason, when nothing runs. */
  readonly cancel: (conversation: ActorId) => Promise<void>;
  /** The main agent's turns (30.4), as `fwa turns`. */
  readonly turns: () => Promise<client.TurnList>;
  /** One turn's diff, as `fwa turns <n>`. */
  readonly turnDiff: (turn: number) => Promise<client.TurnDiff>;
  /** Rewinds to the start of `turn`, as `fwa rewind`. */
  readonly rewind: (turn: number) => Promise<number>;
  /** The signals a query picks (31), as `fwa logs|traces|metrics` reads them. */
  readonly signals: (query: client.SignalQuery) => Promise<client.SignalList>;
  /** Where the signals are kept (31). */
  readonly signalSource: () => Promise<client.SignalSource>;
  /** The session's decisions (27.7), as `/decisions` shows them. */
  readonly decisions: () => Promise<client.DecisionsView>;
  /** A change to them, made by the user. A refusal is thrown, with the reason. */
  readonly changeDecisions: (change: client.DecisionChange) => Promise<client.DecisionsView>;
  /** A request of the user's terminals (32.5). A refusal is thrown, with the reason. */
  readonly terminal: (request: client.TerminalRequest) => Promise<client.TerminalAnswer>;
}

/** Whether a call encoded as `encoded` is at most `limit` bytes, said for a message with images when it is not. */
export function withinLimit(encoded: string, limit: number, carrier: string): Result<null, string> {
  const size = new TextEncoder().encode(encoded).length;
  if (size <= limit) return ok(null);
  return err(`the message with its images would be ${describeSize(size)} as sent, and ${carrier} carries ${describeSize(limit)} at most; attach fewer or smaller images`);
}

/** The client protocol over HTTP. */
export class Api implements ClientApi {
  private readonly token: string;

  constructor(token: string) {
    this.token = token;
  }

  private async request(path: string, init: RequestInit): Promise<Response> {
    const response = await fetch(path, { ...init, headers: { ...init.headers, authorization: `Bearer ${this.token}` }, cache: 'no-store', credentials: 'omit' });
    if (response.ok) return response;
    const refused = parseJson(client.clientError, await response.text());
    if (!refused.ok) throw new ApiError('Protocol', `${path} answered ${response.status} without saying why`);
    throw new ApiError(refused.value.kind, refused.value.detail);
  }

  private async read<T>(path: string, codec: Codec<T>): Promise<T> {
    const response = await this.request(path, { method: 'GET' });
    const parsed = parseJson(codec, await response.text());
    if (!parsed.ok) throw new ApiError('Protocol', `${path}: the answer does not parse at ${parsed.error.path}: expected ${parsed.error.expected}, found ${parsed.error.found}`);
    return parsed.value;
  }

  async session(): Promise<client.SessionInfo> {
    const info = await this.read(`${PREFIX}session`, client.sessionInfo);
    if (info.protocol !== client.CLIENT_PROTOCOL_VERSION) {
      throw new ApiError('Protocol', `the server speaks client protocol ${info.protocol} and this page speaks ${client.CLIENT_PROTOCOL_VERSION}; reload the page`);
    }
    return info;
  }

  graph(): Promise<DirectoryState> {
    return this.read(`${PREFIX}graph`, client.graph);
  }

  page(conversation: ActorId, from: number, limit: number): Promise<client.EventPage> {
    return this.read(`${PREFIX}conversations/${encodeURIComponent(conversation)}/events?from=${from}&limit=${limit}`, client.eventPage);
  }

  files(conversation: ActorId, path: string): Promise<client.WorkspaceListing> {
    return this.read(`${PREFIX}conversations/${encodeURIComponent(conversation)}/files?path=${encodeURIComponent(path)}`, client.workspaceListing);
  }

  file(conversation: ActorId, path: string, offset: number, length: number): Promise<client.FilePiece> {
    return this.read(`${PREFIX}conversations/${encodeURIComponent(conversation)}/file?path=${encodeURIComponent(path)}&offset=${offset}&length=${length}`, client.filePiece);
  }

  fits(text: string, images: readonly Uint8Array[]): Result<null, string> {
    return withinLimit(client.sendRequest.encode({ text, images, priority: 'Interrupt', trace: none }), client.MAX_HTTP_BODY_BYTES, 'a request to the server');
  }

  async send(text: string, images: readonly Uint8Array[], priority: Priority): Promise<void> {
    const body = client.sendRequest.encode({ text, images, priority, trace: none });
    const fits = withinLimit(body, client.MAX_HTTP_BODY_BYTES, 'a request to the server');
    if (!fits.ok) throw new ApiError('BadRequest', fits.error);
    await this.request(`${PREFIX}messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
  }

  async stop(): Promise<void> {
    await this.request(`${PREFIX}stop`, { method: 'POST' });
  }

  commands(): Promise<client.CommandList> {
    return this.read(`${PREFIX}commands`, client.commandList);
  }

  command(line: string, priority: Priority): Promise<client.CommandSent> {
    return this.post(`${PREFIX}commands`, client.commandRequest.encode({ line, priority, trace: none }), client.commandSent);
  }

  private async post<T>(path: string, body: string, codec: Codec<T>): Promise<T> {
    const response = await this.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    const parsed = parseJson(codec, await response.text());
    if (!parsed.ok) throw new ApiError('Protocol', `${path}: the answer does not parse at ${parsed.error.path}: expected ${parsed.error.expected}, found ${parsed.error.found}`);
    return parsed.value;
  }

  agent(conversation: ActorId): Promise<client.AgentInfo> {
    return this.read(`${PREFIX}conversations/${encodeURIComponent(conversation)}/agent`, client.agentInfo);
  }

  layer(conversation: ActorId): Promise<client.LayerDiff> {
    return this.read(`${PREFIX}conversations/${encodeURIComponent(conversation)}/layer`, client.layerDiff);
  }

  async sendTo(conversation: ActorId, text: string, priority: Priority): Promise<void> {
    await this.request(`${PREFIX}conversations/${encodeURIComponent(conversation)}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: client.sendRequest.encode({ text, images: [], priority, trace: none }),
    });
  }

  async cancel(conversation: ActorId): Promise<void> {
    await this.request(`${PREFIX}conversations/${encodeURIComponent(conversation)}/cancel`, { method: 'POST' });
  }

  turns(): Promise<client.TurnList> {
    return this.read(`${PREFIX}turns`, client.turnList);
  }

  turnDiff(turn: number): Promise<client.TurnDiff> {
    return this.read(`${PREFIX}turns/${turn}/diff`, client.turnDiff);
  }

  async rewind(turn: number): Promise<number> {
    return (await this.post(`${PREFIX}turns/${turn}/rewind`, '', client.rewound)).turn;
  }

  signals(query: client.SignalQuery): Promise<client.SignalList> {
    return this.post(`${PREFIX}signals`, client.signalQuery.encode(query), client.signalList);
  }

  signalSource(): Promise<client.SignalSource> {
    return this.read(`${PREFIX}signals/source`, client.signalSource);
  }

  decisions(): Promise<client.DecisionsView> {
    return this.read(`${PREFIX}decisions`, client.decisionsView);
  }

  changeDecisions(change: client.DecisionChange): Promise<client.DecisionsView> {
    return this.post(`${PREFIX}decisions`, client.decisionChange.encode(change), client.decisionsView);
  }

  terminal(request: client.TerminalRequest): Promise<client.TerminalAnswer> {
    return this.post(`${PREFIX}terminal`, client.terminalRequest.encode(request), client.terminalAnswer);
  }

  async follow(conversation: ActorId, from: number, onFrame: (frame: client.Frame) => void, signal: AbortSignal): Promise<FollowEnd> {
    let response: Response;
    try {
      response = await this.request(`${PREFIX}conversations/${encodeURIComponent(conversation)}/follow?from=${from}`, { method: 'GET', signal });
    } catch (cause) {
      if (signal.aborted) return { kind: 'Aborted' };
      if (cause instanceof ApiError) throw cause;
      return { kind: 'Lost', detail: cause instanceof Error ? cause.message : String(cause) };
    }
    if (response.body === null) throw new ApiError('Protocol', 'the followed conversation has no body');
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let pending = '';
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) return signal.aborted ? { kind: 'Aborted' } : { kind: 'Lost', detail: 'the server ended the stream' };
        const progress = sseFeed(pending, decoder.decode(chunk.value, { stream: true }));
        pending = progress.pending;
        for (const message of progress.messages) {
          if (message.event === 'error') {
            const refused = parseJson(client.clientError, message.data);
            return { kind: 'Lost', detail: refused.ok ? refused.value.detail : 'the server ended the stream with an error it did not explain' };
          }
          const parsed = parseJson(client.frame, message.data);
          if (!parsed.ok) throw new ApiError('Protocol', `a frame does not parse at ${parsed.error.path}: expected ${parsed.error.expected}, found ${parsed.error.found}`);
          onFrame(parsed.value);
        }
      }
    } catch (cause) {
      if (signal.aborted) return { kind: 'Aborted' };
      if (cause instanceof ApiError) throw cause;
      return { kind: 'Lost', detail: cause instanceof Error ? cause.message : String(cause) };
    }
  }
}

/**
 * `api` as a page sees it until `ended` aborts. From then on nothing it asked
 * is answered, settled or failed, and no frame is handed on: a page that has
 * ended draws nothing more, even into the document another page now shows.
 */
export function endingWith(api: ClientApi, ended: AbortSignal): ClientApi {
  const held = <T>(asked: () => Promise<T>): Promise<T> => {
    if (ended.aborted) return new Promise<T>(() => undefined);
    return new Promise<T>((resolve, reject) => {
      asked().then(
        (value) => {
          if (!ended.aborted) resolve(value);
        },
        (cause: unknown) => {
          if (!ended.aborted) reject(cause instanceof Error ? cause : new Error(String(cause)));
        },
      );
    });
  };
  return {
    session: () => held(() => api.session()),
    graph: () => held(() => api.graph()),
    page: (conversation, from, limit) => held(() => api.page(conversation, from, limit)),
    send: (text, images, priority) => held(() => api.send(text, images, priority)),
    fits: (text, images) => api.fits(text, images),
    stop: () => held(() => api.stop()),
    follow: (conversation, from, onFrame, signal) =>
      held(() =>
        api.follow(
          conversation,
          from,
          (frame) => {
            if (!ended.aborted) onFrame(frame);
          },
          AbortSignal.any([signal, ended]),
        ),
      ),
    files: (conversation, path) => held(() => api.files(conversation, path)),
    file: (conversation, path, offset, length) => held(() => api.file(conversation, path, offset, length)),
    commands: () => held(() => api.commands()),
    command: (line, priority) => held(() => api.command(line, priority)),
    agent: (conversation) => held(() => api.agent(conversation)),
    layer: (conversation) => held(() => api.layer(conversation)),
    sendTo: (conversation, text, priority) => held(() => api.sendTo(conversation, text, priority)),
    cancel: (conversation) => held(() => api.cancel(conversation)),
    turns: () => held(() => api.turns()),
    turnDiff: (turn) => held(() => api.turnDiff(turn)),
    rewind: (turn) => held(() => api.rewind(turn)),
    signals: (query) => held(() => api.signals(query)),
    signalSource: () => held(() => api.signalSource()),
    decisions: () => held(() => api.decisions()),
    changeDecisions: (change) => held(() => api.changeDecisions(change)),
    terminal: (request) => held(() => api.terminal(request)),
  };
}
