// The client protocol (21.4) over messages: the agent's side. The requests,
// the answers and their encodings are the ones the HTTP server uses; only the
// carrier differs. A followed conversation is sent as fast as the page says it
// can take it, and no faster: the page gives credit for frames, and a follower
// the session has to queue too much for is ended and reattaches (A4).

import { client, parseJson } from '@fwa/codec';
import { answerCall } from '@fwa/runtime';
import type { ClientService, Following, Observer } from '@fwa/runtime';
import type { ClientCall, ClientReply } from '../messages/messages.ts';

interface Follow {
  readonly following: Following;
  credit: number;
  /** The page ended it: what remains is only to say so. */
  closed: boolean;
  wake: (() => void) | undefined;
}

function refused(error: client.ClientError): ClientReply {
  return { kind: 'Refused', error: client.clientError.encode(error) };
}

/** Serves `service`. What is returned takes each call the page sends. `log` is told why a follow failed. */
export function serveClient(service: ClientService, post: (id: number, reply: ClientReply) => void, log: Observer): (id: number, call: ClientCall) => void {
  const follows = new Map<number, Follow>();

  const pump = async (id: number, follow: Follow): Promise<void> => {
    for (;;) {
      if (follow.credit < 1 && !follow.closed) {
        await new Promise<void>((resolve) => {
          follow.wake = resolve;
        });
        continue;
      }
      const step = await follow.following.next();
      if (step.kind === 'Ended') {
        follows.delete(id);
        post(id, { kind: 'FollowEnded', error: step.error.kind === 'Some' ? client.clientError.encode(step.error.value) : '' });
        return;
      }
      if (follow.closed) continue;
      follow.credit -= 1;
      post(id, { kind: 'Frame', frame: client.frame.encode(step.frame) });
    }
  };

  return (id, call) => {
    switch (call.kind) {
      case 'Session':
        post(id, { kind: 'Ok', body: client.sessionInfo.encode(service.info()) });
        return;
      case 'Graph':
        post(id, { kind: 'Ok', body: client.graph.encode(service.graph()) });
        return;
      case 'Page': {
        const page = service.page(call.conversation, call.from, call.limit);
        post(id, page.ok ? { kind: 'Ok', body: client.eventPage.encode(page.value) } : refused(page.error));
        return;
      }
      case 'Send': {
        const request = parseJson(client.sendRequest, call.body);
        if (!request.ok) {
          post(id, refused({ kind: 'BadRequest', detail: `the message does not parse at ${request.error.path}: expected ${request.error.expected}` }));
          return;
        }
        const sent = service.send(request.value);
        post(id, sent.ok ? { kind: 'Ok', body: '' } : refused(sent.error));
        return;
      }
      case 'Stop':
        service.stop();
        post(id, { kind: 'Ok', body: '' });
        return;
      case 'Files':
        void service.files(call.conversation, call.path).then(
          (listing) => post(id, listing.ok ? { kind: 'Ok', body: client.workspaceListing.encode(listing.value) } : refused(listing.error)),
          (cause: unknown) => post(id, refused({ kind: 'ServerError', detail: `the workspace could not be read: ${cause instanceof Error ? cause.message : String(cause)}` })),
        );
        return;
      case 'File':
        void service.file(call.conversation, call.path, call.offset, call.length).then(
          (piece) => post(id, piece.ok ? { kind: 'Ok', body: client.filePiece.encode(piece.value) } : refused(piece.error)),
          (cause: unknown) => post(id, refused({ kind: 'ServerError', detail: `the workspace could not be read: ${cause instanceof Error ? cause.message : String(cause)}` })),
        );
        return;
      case 'Commands':
        void service.commands().then(
          (list) => post(id, { kind: 'Ok', body: client.commandList.encode(list) }),
          (cause: unknown) => post(id, refused({ kind: 'ServerError', detail: `the prompt templates could not be read: ${cause instanceof Error ? cause.message : String(cause)}` })),
        );
        return;
      case 'Command': {
        const request = parseJson(client.commandRequest, call.body);
        if (!request.ok) {
          post(id, refused({ kind: 'BadRequest', detail: `the command does not parse at ${request.error.path}: expected ${request.error.expected}` }));
          return;
        }
        void service.command(request.value).then(
          (sent) => post(id, sent.ok ? { kind: 'Ok', body: client.commandSent.encode(sent.value) } : refused(sent.error)),
          (cause: unknown) => post(id, refused({ kind: 'ServerError', detail: `the prompt templates could not be read: ${cause instanceof Error ? cause.message : String(cause)}` })),
        );
        return;
      }
      case 'Ask': {
        const request = parseJson(client.channelCall, call.body);
        if (!request.ok) {
          post(id, refused({ kind: 'BadRequest', detail: `the call does not parse at ${request.error.path}: expected ${request.error.expected}` }));
          return;
        }
        const asked = request.value;
        if (asked.kind === 'Hello' || asked.kind === 'Follow' || asked.kind === 'Unfollow') {
          post(id, refused({ kind: 'BadRequest', detail: `${asked.kind} is not asked this way: the page follows with Follow, and is admitted when it opens the session` }));
          return;
        }
        void answerCall(service, asked).then(
          (answered) => post(id, answered.ok ? { kind: 'Ok', body: client.channelAnswer.encode(answered.value) } : refused(answered.error)),
          (cause: unknown) => post(id, refused({ kind: 'ServerError', detail: `${asked.kind} failed: ${cause instanceof Error ? cause.message : String(cause)}` })),
        );
        return;
      }
      case 'Follow': {
        if (follows.has(id) || call.credit < 1) {
          post(id, refused({ kind: 'BadRequest', detail: 'a follow needs an id of its own and credit for at least one frame' }));
          return;
        }
        const following = service.follow(call.conversation, call.from);
        if (!following.ok) {
          post(id, refused(following.error));
          return;
        }
        const follow: Follow = { following: following.value, credit: call.credit, closed: false, wake: undefined };
        follows.set(id, follow);
        post(id, { kind: 'Ok', body: '' });
        // A follow that fails is ended like one the session ended: the page follows again from what it has (A4).
        pump(id, follow).catch((cause: unknown) => {
          follows.delete(id);
          log.error(`follow ${id} failed: ${cause instanceof Error ? (cause.stack ?? cause.message) : String(cause)}`);
          post(id, { kind: 'FollowEnded', error: '' });
        });
        return;
      }
      case 'Credit': {
        const follow = follows.get(call.follow);
        if (follow !== undefined && call.frames > 0) {
          follow.credit += call.frames;
          const wake = follow.wake;
          follow.wake = undefined;
          if (wake !== undefined) wake();
        }
        return;
      }
      case 'Unfollow': {
        const follow = follows.get(call.follow);
        if (follow === undefined) return;
        follow.following.close();
        // A follower waiting for credit is woken to see that it has ended.
        follow.closed = true;
        const wake = follow.wake;
        follow.wake = undefined;
        if (wake !== undefined) wake();
        return;
      }
    }
  };
}
