// The web client as a server sends it (design 21.4): the token, and the views
// over the server's WebSocket. The server that sends this page serves the
// WebSocket beside its HTTP routes, so the page uses it and nothing else.

import { client } from '@fwa/codec';
import { ApiError } from './api.ts';
import { ChannelApi } from './channel-api.ts';
import { Page, message, need } from './page.ts';

const TOKEN_KEY = 'fwa.token';

// --- the token (kept for the tab, never in the address once read) ------------------------------------

function takeToken(): string | undefined {
  const fragment = new URLSearchParams(location.hash.startsWith('#') ? location.hash.slice(1) : '');
  const given = fragment.get('token');
  if (given !== null && given !== '') {
    sessionStorage.setItem(TOKEN_KEY, given);
    fragment.delete('token');
    const rest = fragment.toString();
    history.replaceState(null, '', `${location.pathname}${location.search}${rest === '' ? '' : `#${rest}`}`);
    return given;
  }
  return sessionStorage.getItem(TOKEN_KEY) ?? undefined;
}

// --- starting ----------------------------------------------------------------------------------------

async function begin(token: string): Promise<void> {
  const gate = need('#gate', HTMLElement);
  const app = need('#app', HTMLElement);
  const problem = need('#gate-problem', HTMLElement);
  const api = new ChannelApi(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/v${client.CLIENT_PROTOCOL_VERSION}/channel`, token);
  try {
    const info = await api.session();
    gate.hidden = true;
    app.hidden = false;
    new Page(api, info).start();
  } catch (cause) {
    if (cause instanceof ApiError && cause.refusal === 'Unauthorized') sessionStorage.removeItem(TOKEN_KEY);
    gate.hidden = false;
    app.hidden = true;
    problem.textContent = cause instanceof ApiError && cause.refusal === 'Unauthorized' ? 'The server refused that token.' : `The server cannot be reached: ${message(cause)}`;
  }
}

need('#gate-form', HTMLFormElement).addEventListener('submit', (event) => {
  event.preventDefault();
  const token = need('#gate-token', HTMLInputElement).value.trim();
  if (token === '') return;
  sessionStorage.setItem(TOKEN_KEY, token);
  void begin(token);
});

const token = takeToken();
if (token === undefined) {
  need('#gate', HTMLElement).hidden = false;
} else {
  void begin(token);
}
