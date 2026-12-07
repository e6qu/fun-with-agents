// The client protocol (21.4) over messages: the page's side. The views are
// given this where a server's page is given the protocol over its WebSocket
// channel; the answers are parsed with the same codecs.

import { client, parseJson } from '@fwa/codec';
import type { Codec } from '@fwa/codec';
import type { ActorId, DirectoryState, Priority, Result } from '@fwa/core';
import { none, ok } from '@fwa/core';
import { ApiError } from '@fwa/ui-web/api';
import type { ClientApi, FollowEnd } from '@fwa/ui-web/api';
import type { ClientCall, ClientReply } from '../../messages/messages.ts';

/** How many frames of one followed conversation the agent may send before the page has handled any. */
const FOLLOW_WINDOW = 256;

type Handler = (reply: ClientReply | { readonly kind: 'Lost'; readonly detail: string }) => void;

function refusal(encoded: string): ApiError {
  const parsed = parseJson(client.clientError, encoded);
  return parsed.ok ? new ApiError(parsed.value.kind, parsed.value.detail) : new ApiError('Protocol', 'the agent refused a request without saying why');
}

export class PortApi implements ClientApi {
  private readonly post: (id: number, call: ClientCall) => void;
  private readonly handlers = new Map<number, Handler>();
  private nextId = 1;

  /** Told each message the agent accepted from the page, after it did. */
  private readonly sent: (text: string) => void;

  /** `post` sends one call to the agent's Worker, whichever Worker that is at the time. */
  constructor(post: (id: number, call: ClientCall) => void, sent: (text: string) => void = () => undefined) {
    this.post = post;
    this.sent = sent;
  }

  /** One reply from the agent. */
  deliver(id: number, reply: ClientReply): void {
    this.handlers.get(id)?.(reply);
  }

  /** The agent's Worker is gone: nothing asked of it will be answered. The views ask again (A4). */
  lost(detail: string): void {
    const waiting = [...this.handlers.values()];
    this.handlers.clear();
    for (const handler of waiting) handler({ kind: 'Lost', detail });
  }

  private ask(call: ClientCall): Promise<string> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.handlers.set(id, (reply) => {
        this.handlers.delete(id);
        if (reply.kind === 'Ok') resolve(reply.body);
        else if (reply.kind === 'Refused') reject(refusal(reply.error));
        else if (reply.kind === 'Lost') reject(new Error(reply.detail));
        else reject(new ApiError('Protocol', `the agent answered a request with ${reply.kind}`));
      });
      this.post(id, call);
    });
  }

  private async read<T>(call: ClientCall, codec: Codec<T>): Promise<T> {
    const parsed = parseJson(codec, await this.ask(call));
    if (!parsed.ok) throw new ApiError('Protocol', `${call.kind}: the answer does not parse at ${parsed.error.path}: expected ${parsed.error.expected}, found ${parsed.error.found}`);
    return parsed.value;
  }

  readonly session = async (): Promise<client.SessionInfo> => {
    const info = await this.read({ kind: 'Session' }, client.sessionInfo);
    if (info.protocol !== client.CLIENT_PROTOCOL_VERSION) {
      throw new ApiError('Protocol', `the agent speaks client protocol ${info.protocol} and this page speaks ${client.CLIENT_PROTOCOL_VERSION}; reload the page`);
    }
    return info;
  };

  readonly graph = (): Promise<DirectoryState> => this.read({ kind: 'Graph' }, client.graph);

  readonly page = (conversation: ActorId, from: number, limit: number): Promise<client.EventPage> => this.read({ kind: 'Page', conversation, from, limit }, client.eventPage);

  readonly files = (conversation: ActorId, path: string): Promise<client.WorkspaceListing> => this.read({ kind: 'Files', conversation, path }, client.workspaceListing);

  readonly file = (conversation: ActorId, path: string, offset: number, length: number): Promise<client.FilePiece> =>
    this.read({ kind: 'File', conversation, path, offset, length }, client.filePiece);

  /** Messages between the page and the agent's Worker have no limit of their own: the session's image limits are the only ones. */
  readonly fits = (): Result<null, string> => ok(null);

  readonly send = async (text: string, images: readonly Uint8Array[], priority: Priority): Promise<void> => {
    await this.ask({ kind: 'Send', body: client.sendRequest.encode({ text, images, priority, trace: none }) });
    this.sent(text);
  };

  readonly stop = async (): Promise<void> => {
    await this.ask({ kind: 'Stop' });
  };

  readonly commands = (): Promise<client.CommandList> => this.read({ kind: 'Commands' }, client.commandList);

  readonly command = (line: string, priority: Priority): Promise<client.CommandSent> =>
    this.read({ kind: 'Command', body: client.commandRequest.encode({ line, priority, trace: none }) }, client.commandSent);

  /** A call of the client protocol that the agent answers as a channel would, with the answer of kind `kind`. */
  private async call<K extends client.ChannelAnswer['kind']>(call: client.ChannelCall, kind: K): Promise<Extract<client.ChannelAnswer, { readonly kind: K }>> {
    const answer = await this.read({ kind: 'Ask', body: client.channelCall.encode(call) }, client.channelAnswer);
    if (!isKind(answer, kind)) throw new ApiError('Protocol', `the agent answered a ${call.kind} call with ${answer.kind}`);
    return answer;
  }

  readonly agent = async (conversation: ActorId): Promise<client.AgentInfo> => (await this.call({ kind: 'Agent', id: 0, conversation }, 'Agent')).agent;

  readonly layer = async (conversation: ActorId): Promise<client.LayerDiff> => (await this.call({ kind: 'Layer', id: 0, conversation }, 'Layer')).layer;

  readonly sendTo = async (conversation: ActorId, text: string, priority: Priority): Promise<void> => {
    await this.call({ kind: 'SendTo', id: 0, conversation, request: { text, images: [], priority, trace: none } }, 'Sent');
  };

  readonly cancel = async (conversation: ActorId): Promise<void> => {
    await this.call({ kind: 'Cancel', id: 0, conversation }, 'Cancelling');
  };

  readonly turns = async (): Promise<client.TurnList> => (await this.call({ kind: 'Turns', id: 0 }, 'Turns')).list;

  readonly turnDiff = async (turn: number): Promise<client.TurnDiff> => (await this.call({ kind: 'TurnDiff', id: 0, turn }, 'TurnDiff')).diff;

  readonly rewind = async (turn: number): Promise<number> => (await this.call({ kind: 'Rewind', id: 0, turn }, 'Rewound')).turn;

  readonly signals = async (query: client.SignalQuery): Promise<client.SignalList> => (await this.call({ kind: 'Signals', id: 0, query }, 'Signals')).list;

  readonly signalSource = async (): Promise<client.SignalSource> => (await this.call({ kind: 'SignalSource', id: 0 }, 'SignalSource')).source;

  readonly decisions = async (): Promise<client.DecisionsView> => (await this.call({ kind: 'Decisions', id: 0 }, 'Decisions')).decisions;

  readonly changeDecisions = async (change: client.DecisionChange): Promise<client.DecisionsView> => (await this.call({ kind: 'ChangeDecisions', id: 0, change }, 'DecisionsChanging')).decisions;

  readonly terminal = async (request: client.TerminalRequest): Promise<client.TerminalAnswer> => (await this.call({ kind: 'Terminal', id: 0, request }, 'Terminal')).answer;

  readonly follow = (conversation: ActorId, from: number, onFrame: (frame: client.Frame) => void, signal: AbortSignal): Promise<FollowEnd> => {
    if (signal.aborted) return Promise.resolve({ kind: 'Aborted' });
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      let handled = 0;
      const abort = (): void => this.post(id, { kind: 'Unfollow', follow: id });
      const finish = (end: () => void): void => {
        this.handlers.delete(id);
        signal.removeEventListener('abort', abort);
        end();
      };
      this.handlers.set(id, (reply) => {
        switch (reply.kind) {
          case 'Ok':
            return;
          case 'Refused':
            finish(() => reject(refusal(reply.error)));
            return;
          case 'Lost':
            finish(() => resolve(signal.aborted ? { kind: 'Aborted' } : { kind: 'Lost', detail: reply.detail }));
            return;
          case 'FollowEnded': {
            const error = reply.error === '' ? undefined : parseJson(client.clientError, reply.error);
            const detail = error === undefined ? 'the agent ended the stream' : error.ok ? error.value.detail : 'the agent ended the stream with an error it did not explain';
            finish(() => resolve(signal.aborted ? { kind: 'Aborted' } : { kind: 'Lost', detail }));
            return;
          }
          case 'Frame': {
            const parsed = parseJson(client.frame, reply.frame);
            if (!parsed.ok) {
              abort();
              finish(() => reject(new ApiError('Protocol', `a frame does not parse at ${parsed.error.path}: expected ${parsed.error.expected}, found ${parsed.error.found}`)));
              return;
            }
            if (!signal.aborted) onFrame(parsed.value);
            handled += 1;
            if (handled >= FOLLOW_WINDOW / 2) {
              this.post(id, { kind: 'Credit', follow: id, frames: handled });
              handled = 0;
            }
            return;
          }
        }
      });
      signal.addEventListener('abort', abort, { once: true });
      this.post(id, { kind: 'Follow', conversation, from, credit: FOLLOW_WINDOW });
    });
  };
}

function isKind<K extends client.ChannelAnswer['kind']>(answer: client.ChannelAnswer, kind: K): answer is Extract<client.ChannelAnswer, { readonly kind: K }> {
  return answer.kind === kind;
}
