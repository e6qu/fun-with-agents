// The ticket a client presents in the address of a session's socket on
// Cloudflare (21.4): an HMAC-SHA256 of the session's name, keyed with the
// client token, as the client protocol fixes it (`client.sessionTicketMessage`).
// The agent's Worker checks it before it names a Durable Object, so a caller
// without the token cannot make the platform create an object, whatever names
// it asks for. The ticket opens nothing by itself: the socket still presents
// the token as its first message, and the object checks that. A ticket is
// bound to one name, so one seen in a log reaches that session's object and
// no other, and the token cannot be recovered from it.

import { client } from '@fwa/codec';

function key(token: string, usage: 'sign' | 'verify'): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', new TextEncoder().encode(token), { name: 'HMAC', hash: 'SHA-256' }, false, [usage]);
}

/** The ticket for the session `name`, made with the client token. */
export async function sessionTicket(token: string, name: string): Promise<string> {
  return client.encodeSessionTicket(new Uint8Array(await crypto.subtle.sign('HMAC', await key(token, 'sign'), client.sessionTicketMessage(name))));
}

/** Whether `ticket` is the ticket for `name` under the client token. Compared by the platform's HMAC verification, in constant time. */
export async function ticketMatches(token: string, name: string, ticket: string): Promise<boolean> {
  const mac = client.decodeSessionTicket(ticket);
  if (mac.kind === 'None') return false;
  return crypto.subtle.verify('HMAC', await key(token, 'verify'), mac.value, client.sessionTicketMessage(name));
}
