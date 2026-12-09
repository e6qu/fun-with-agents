// The web client's page as the Cloudflare host sends it (design 21.4): the
// agent's Worker sends it at each session's address, `/sessions/<name>/`,
// and the page opens that session's socket. There is no home and no HTTP
// route: the socket is all there is.

import { startWebClient } from '@fwa/ui-web/start';
import { sessionOfPage } from '../agent/session-address.ts';
import { SocketApi } from './socket-api.ts';

const session = sessionOfPage(location.pathname);

startWebClient({
  session,
  home: false,
  opens:
    session === undefined
      ? { kind: 'Nothing', why: 'This address names no session: open /sessions/<name>/.' }
      : { kind: 'Session', connect: (token, refused) => new SocketApi(session, token, refused) },
  tokenSource: 'Paste the client token this deployment was given.',
});
