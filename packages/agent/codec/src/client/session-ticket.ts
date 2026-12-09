// The ticket a client presents in the address of a session's socket where the
// host names a session's object only for a caller that holds the client token
// (design 21.4, on Cloudflare): an HMAC-SHA256 of the session's name, keyed
// with the token. The client signs it and the host checks it, each with its
// platform's WebCrypto; what is signed, how a ticket is written and where it
// is presented are fixed here, the same for both.
//
// A ticket is bound to one name, so one seen in a log reaches that session's
// object and no other, and the token cannot be recovered from it. It opens
// nothing by itself: the socket still presents the token as its first message.

import { fromBase64, none, some, toBase64, utf8Encode } from '@fwa/core';
import type { Option } from '@fwa/core';

/** What is signed before the name, so that a ticket is no HMAC the token makes for any other purpose. */
const TICKET_CONTEXT = 'fwa session ticket\n';

/** The bytes a session's ticket is the HMAC-SHA256 of. */
export function sessionTicketMessage(name: string): Uint8Array<ArrayBuffer> {
  return new Uint8Array(utf8Encode(`${TICKET_CONTEXT}${name}`));
}

/** A ticket as an address carries it: the MAC in base64url, without padding. */
export function encodeSessionTicket(mac: Uint8Array): string {
  return toBase64(mac).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

/** The MAC a ticket holds, or none when the text is not base64url without padding. */
export function decodeSessionTicket(ticket: string): Option<Uint8Array<ArrayBuffer>> {
  if (!/^[A-Za-z0-9_-]*$/.test(ticket) || ticket.length % 4 === 1) return none;
  const padded = ticket.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat((4 - (ticket.length % 4)) % 4);
  const decoded = fromBase64(padded);
  return decoded.kind === 'Bytes' ? some(new Uint8Array(decoded.bytes)) : none;
}

/** Where a session's socket is opened, with its ticket: under the session's own address. */
export function sessionConnectPath(name: string, ticket: string): string {
  return `/sessions/${name}/connect?ticket=${ticket}`;
}
