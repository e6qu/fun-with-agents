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

  /** `post` sends one call to the agent's Worker, whichever Worker that is at the time. */
  constructor(post: (id: number, call: ClientCall) => void) {
    this.post = post;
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
  };

  readonly stop = async (): Promise<void> => {
    await this.ask({ kind: 'Stop' });
  };

  readonly commands = (): Promise<client.CommandList> => this.read({ kind: 'Commands' }, client.commandList);

  readonly command = (line: string, priority: Priority): Promise<client.CommandSent> =>
    this.read({ kind: 'Command', body: client.commandRequest.encode({ line, priority, trace: none }) }, client.commandSent);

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
