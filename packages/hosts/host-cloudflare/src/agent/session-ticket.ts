// The ticket a client presents in the address of a session's socket on
// Cloudflare (21.4): an HMAC-SHA256 of the session's name, keyed with the
// client token. The agent's Worker checks it before it names a Durable Object,
// so a caller without the token cannot make the platform create an object,
// whatever names it asks for. The ticket opens nothing by itself: the socket
// still presents the token as its first message, and the object checks that.
// A ticket is bound to one name, so one seen in a log reaches that session's
// object and no other, and the token cannot be recovered from it.

/** What is signed besides the name, so that a ticket is no HMAC the token makes for any other purpose. */
const CONTEXT = 'fwa session ticket\n';

const encoder = new TextEncoder();

function key(token: string, usage: 'sign' | 'verify'): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', encoder.encode(token), { name: 'HMAC', hash: 'SHA-256' }, false, [usage]);
}

function base64url(bytes: Uint8Array): string {
  let text = '';
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

/** The bytes of a base64url text, or none when it is not one. */
function fromBase64url(text: string): Uint8Array<ArrayBuffer> | undefined {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) return undefined;
  try {
    const binary = atob(text.replaceAll('-', '+').replaceAll('_', '/'));
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
  } catch {
    return undefined;
  }
}

/** The ticket for the session `name`, made with the client token. */
export async function sessionTicket(token: string, name: string): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.sign('HMAC', await key(token, 'sign'), encoder.encode(CONTEXT + name))));
}

/** Whether `ticket` is the ticket for `name` under the client token. Compared by the platform's HMAC verification, in constant time. */
export async function ticketMatches(token: string, name: string, ticket: string): Promise<boolean> {
  const bytes = fromBase64url(ticket);
  if (bytes === undefined) return false;
  return crypto.subtle.verify('HMAC', await key(token, 'verify'), bytes, encoder.encode(CONTEXT + name));
}
