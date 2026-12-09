// The messages of a session's socket on the Cloudflare host (21.4): the
// agent's Worker serves them (`client-socket.ts`), and the web client's page
// sends them (`page/socket-api.ts`). Pure: no I/O.
//
// The first message is `Hello` with the client token. Every other message
// from the client is one call, `{ id, call }`, and every message to it one
// answer, `{ id, reply }`: the calls and answers of the browser host's page
// and agent, whose encodings these are.

import { fields, integer, literal, string } from '@fwa/codec';
import type { Codec } from '@fwa/codec';
import { clientCall, clientReply } from '@fwa/host-browser/messages';
import type { ClientCall, ClientReply } from '@fwa/host-browser/messages';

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

/**
 * The largest message the platform takes from a client: 32 MiB. A larger
 * one closes the socket with 1009, so the page refuses to send one.
 */
export const MAX_SOCKET_MESSAGE_BYTES = 32 * 1024 * 1024;
