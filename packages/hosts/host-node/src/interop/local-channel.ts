// The client protocol inside this process: the dialects `fwa rpc` and
// `fwa acp` speak translate their messages into the protocol's calls and read
// its replies, on the same admitted channel `fwa rpc --dialect fwa` carries as
// JSON lines (`channelCalls`). There is no second way into a session: each
// dialect is a client of it, like the web client.

import { err, ok } from '@fwa/core';
import type { Result } from '@fwa/core';
import type { client } from '@fwa/codec';
import { channelCalls } from '@fwa/runtime';
import type { AdmittedCall, ClientService } from '@fwa/runtime';

/** What a follow is told: each frame, in order, and its end once. */
export interface FollowHandler {
  /** The next frame is not taken until this resolves: a slow writer slows the follow (21.4). */
  readonly frame: (frame: client.Frame) => Promise<void>;
  readonly ended: (error: client.ClientError | undefined) => void;
}

export class LocalChannel {
  private readonly calls: ReturnType<typeof channelCalls>;
  private readonly waiting = new Map<number, (answer: Result<client.ChannelAnswer, client.ClientError>) => void>();
  private readonly follows = new Map<number, FollowHandler>();
  private nextId = 1;

  /** `failed` is told when the service fails while answering: the process ends, as a server's channel does. */
  constructor(service: ClientService, failed: (cause: unknown) => void) {
    this.calls = channelCalls(service, (reply) => this.received(reply), failed);
  }

  private received(reply: client.ChannelReply): Promise<void> {
    switch (reply.kind) {
      case 'Welcome':
        return Promise.resolve();
      case 'Answer':
      case 'Refused': {
        const waiter = this.waiting.get(reply.id);
        this.waiting.delete(reply.id);
        if (waiter === undefined) throw new Error(`the channel answered call ${reply.id}, which nobody is waiting for`);
        waiter(reply.kind === 'Answer' ? ok(reply.answer) : err(reply.error));
        return Promise.resolve();
      }
      case 'Frame': {
        const handler = this.follows.get(reply.id);
        return handler === undefined ? Promise.resolve() : handler.frame(reply.frame);
      }
      case 'Ended': {
        const handler = this.follows.get(reply.id);
        this.follows.delete(reply.id);
        handler?.ended(reply.error.kind === 'Some' ? reply.error.value : undefined);
        return Promise.resolve();
      }
    }
  }

  /** Makes one call, with an id of the channel's choosing, and waits for its answer or the reason it was refused. */
  ask(make: (id: number) => AdmittedCall): Promise<Result<client.ChannelAnswer, client.ClientError>> {
    const id = this.nextId;
    this.nextId += 1;
    const answered = new Promise<Result<client.ChannelAnswer, client.ClientError>>((resolve) => this.waiting.set(id, resolve));
    this.calls.call(make(id));
    return answered;
  }

  /** Follows `conversation` from sequence number `from`. Resolves with the follow's id once it has begun. */
  async follow(conversation: string, from: number, handler: FollowHandler): Promise<Result<number, client.ClientError>> {
    let followed = 0;
    const answer = await this.ask((id) => {
      followed = id;
      this.follows.set(id, handler);
      return { kind: 'Follow', id, conversation, from };
    });
    if (!answer.ok) {
      this.follows.delete(followed);
      return answer;
    }
    return ok(followed);
  }

  /** Ends every follow: the client has gone. */
  close(): void {
    this.calls.closeAll();
  }
}
