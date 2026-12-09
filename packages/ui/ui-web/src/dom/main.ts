// The web client as a server sends it (design 21.4): the views over the
// server's WebSocket. The server that sends this page serves the WebSocket
// beside its HTTP routes, so the page uses it and nothing else.
//
// A server of many sessions (design 32.6) serves each at /sessions/<name>/,
// and at / its home: the list of its sessions. It marks the page it sends, and
// the page knows from its address which session, if any, it shows.

import { client } from '@fwa/codec';
import { ChannelApi } from './channel-api.ts';
import { sessionOfAddress } from './home-api.ts';
import { startWebClient } from './start.ts';

const session = sessionOfAddress(location.pathname);
const base = session === undefined ? '/' : `/sessions/${session}/`;
const channel = `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}${base}v${client.CLIENT_PROTOCOL_VERSION}/channel`;

startWebClient({
  session,
  home: document.documentElement.dataset['home'] === 'true',
  opens: { kind: 'Session', connect: (token, refused) => new ChannelApi(channel, token, refused) },
  tokenSource: 'Paste the one fwa serve printed.',
});
