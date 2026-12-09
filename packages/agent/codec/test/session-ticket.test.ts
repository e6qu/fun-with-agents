// The ticket of a session's socket (21.4) as the client protocol writes it:
// base64url without padding, read back to the same bytes, and anything else
// is no ticket.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { client } from '../src/index.ts';

test('a ticket is the MAC in base64url without padding, and reads back to the same bytes', () => {
  for (const length of [0, 1, 2, 3, 31, 32, 33]) {
    const mac = Uint8Array.from({ length }, (_, index) => (index * 97 + 251) % 256);
    const ticket = client.encodeSessionTicket(mac);
    assert.match(ticket, /^[A-Za-z0-9_-]*$/);
    const read = client.decodeSessionTicket(ticket);
    assert.equal(read.kind, 'Some');
    if (read.kind === 'Some') assert.deepEqual([...read.value], [...mac]);
  }
  assert.equal(client.encodeSessionTicket(new Uint8Array([0xfb, 0xff])), '-_8');
});

test('text that is not base64url without padding is no ticket', () => {
  for (const text of ['+/8', 'AA==', 'A', 'AAAAA', 'A A', 'Ä']) assert.equal(client.decodeSessionTicket(text).kind, 'None', text);
});

test('what is signed names the purpose and the session, and the ticket goes in the session\'s connect address', () => {
  assert.equal(new TextDecoder().decode(client.sessionTicketMessage('web')), 'fwa session ticket\nweb');
  assert.equal(client.sessionConnectPath('web', 'abc'), '/sessions/web/connect?ticket=abc');
});
