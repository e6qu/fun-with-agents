// The client protocol (21.4) over a hibernating WebSocket (7.3: "Transport:
// RPC, hibernating WebSocket"). The calls, the answers and their encodings are
// the ones the browser host's page and agent exchange, and the serving is the
// same code (`serveClient`); only the carrier differs. Each WebSocket message
// is one call from the client, `{ id, call }`, or one answer to it,
// `{ id, reply }`.
//
// A socket outlives the instance of the object that accepted it: the platform
// may evict an idle object and keep its sockets open. What a socket follows
// is in memory and goes with the instance, so the follows a socket had are
// written in its attachment, and a new instance that hears from the socket
// first tells it each of them has ended. The client follows again from the
// last event it has (A4).
//
// The first message is `{"kind":"Hello","token":"<token>"}`, as on the Node
// server's channel (21.4): nothing else is read before it, the token is never
// in the address, and a socket that presents the wrong one is closed. Whether
// a socket presented it is in its attachment too, so it outlives the instance,
// and so is when it was accepted: one that has not presented the token within
// a deadline is closed, as on Node.

import { boolean, fields, integer, list, literal, parseJson, string } from '@fwa/codec';
import type { Codec } from '@fwa/codec';
import { clientCall, clientReply } from '@fwa/host-browser/messages';
import type { ClientCall, ClientReply } from '@fwa/host-browser/messages';
import { serveClient } from '@fwa/host-browser/client-serve';
import type { ClientService } from '@fwa/runtime';
import type { PlatformWebSocket } from '../platform/platform.ts';

export interface SocketCall {
  readonly id: number;
  readonly call: ClientCall;
}

export interface SocketReply {
  readonly id: number;
  readonly reply: ClientReply;
}

/** The WebSocket close code for a client that broke the protocol (RFC 6455, 7.4.1). */
export const CLOSE_POLICY_VIOLATION = 1008;

export const socketCall: Codec<SocketCall> = fields<SocketCall>({ id: integer, call: clientCall });
export const socketReply: Codec<SocketReply> = fields<SocketReply>({ id: integer, reply: clientReply });

/** The first message a client sends: the token the agent's Worker was deployed with. */
export interface SocketHello {
  readonly kind: 'Hello';
  readonly token: string;
}

export const socketHello: Codec<SocketHello> = fields<SocketHello>({ kind: literal('Hello'), token: string });

/** What a socket's attachment holds: the session it was opened for, when it was accepted (ms since the epoch), whether it presented the token, and the follows open on it. */
interface Attachment {
  readonly session: string;
  readonly acceptedAt: number;
  readonly admitted: boolean;
  readonly follows: readonly number[];
}

const attachment: Codec<Attachment> = fields<Attachment>({ session: string, acceptedAt: integer, admitted: boolean, follows: list(integer) });

export function attach(socket: PlatformWebSocket, session: string, acceptedAt: number): void {
  socket.serializeAttachment(attachment.encode({ session, acceptedAt, admitted: false, follows: [] }));
}

/** Records that the socket presented the token. */
export function admit(socket: PlatformWebSocket, accepted: Attachment): void {
  socket.serializeAttachment(attachment.encode({ ...accepted, admitted: true, follows: [] }));
}

export function attachmentOf(socket: PlatformWebSocket): Attachment | undefined {
  const stored = socket.deserializeAttachment();
  if (typeof stored !== 'string') return undefined;
  const parsed = parseJson(attachment, stored);
  return parsed.ok ? parsed.value : undefined;
}

/** Serves one socket. What is returned takes each message the socket sends. */
export function serveSocket(socket: PlatformWebSocket, service: ClientService, diagnostics: (text: string) => void): (message: string) => void {
  const session = attachmentOf(socket)?.session ?? '';
  const acceptedAt = attachmentOf(socket)?.acceptedAt ?? 0;
  const send = (id: number, reply: ClientReply): void => socket.send(socketReply.encode({ id, reply }));
  // Follows an instance before this one served are gone with it.
  for (const id of attachmentOf(socket)?.follows ?? []) send(id, { kind: 'FollowEnded', error: '' });
  const follows = new Set<number>();
  const asked = new Set<number>();
  // Only a socket that presented the token is served.
  const save = (): void => socket.serializeAttachment(attachment.encode({ session, acceptedAt, admitted: true, follows: [...follows] }));
  save();
  const call = serveClient(service, (id, reply) => {
    if (asked.has(id) && reply.kind !== 'Frame') {
      asked.delete(id);
      if (reply.kind === 'Ok') follows.add(id);
      save();
    } else if (reply.kind === 'FollowEnded') {
      follows.delete(id);
      save();
    }
    try {
      send(id, reply);
    } catch (cause) {
      diagnostics(`a client socket could not be written to: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }, diagnostics);
  return (message) => {
    const parsed = parseJson(socketCall, message);
    if (!parsed.ok) {
      // A client that broke the protocol is told so by the close, as on Node, rather than left waiting for an answer.
      diagnostics(`a client sent a message that does not parse at ${parsed.error.path}`);
      socket.close(CLOSE_POLICY_VIOLATION, `a call does not parse at ${parsed.error.path}`);
      return;
    }
    if (parsed.value.call.kind === 'Follow') asked.add(parsed.value.id);
    call(parsed.value.id, parsed.value.call);
  };
}

/** Ends what a socket that closed was following. */
export function closeSocket(serve: (message: string) => void, socket: PlatformWebSocket): void {
  let id = -1;
  for (const follow of attachmentOf(socket)?.follows ?? []) serve(socketCall.encode({ id: (id -= 1), call: { kind: 'Unfollow', follow } }));
}
