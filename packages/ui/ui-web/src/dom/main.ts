// The web client as a server sends it (design 21.4): the token, and the views
// over the server's WebSocket. The server that sends this page serves the
// WebSocket beside its HTTP routes, so the page uses it and nothing else.
//
// A server that cannot be reached is tried again with the token the tab holds;
// a server that refuses the token, at the start or later, has the page ask for
// it again and say why.

import { client } from '@fwa/codec';
import { ApiError } from './api.ts';
import { ChannelApi } from './channel-api.ts';
import { Page, message, need, preparePage, showScreen } from './page.ts';

const TOKEN_KEY = 'fwa.token';
/** The first wait before a server that could not be reached is tried again; each failure doubles it, up to the most. */
const FIRST_RETRY_MS = 1000;
const MOST_RETRY_MS = 30_000;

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

const gate = need('#gate', HTMLElement);
const problem = need('#gate-problem', HTMLElement);
const tokenInput = need('#gate-token', HTMLInputElement);

preparePage();

/** Shows the gate, with the focus in its field unless the reader is already in the gate (A14). */
function showGate(text: string, tokenRefused: boolean): void {
  showScreen('Gate');
  problem.textContent = text;
  // The field is marked wrong only when the token was what was refused; the problem line describes it either way.
  if (tokenRefused) tokenInput.setAttribute('aria-invalid', 'true');
  else tokenInput.removeAttribute('aria-invalid');
  if (!gate.contains(document.activeElement)) tokenInput.focus();
}

/** The server refused the token: it is forgotten, and asked for again. Whatever was trying is over. */
function refused(detail: string): void {
  attempt += 1;
  sessionStorage.removeItem(TOKEN_KEY);
  // The server's own words are added only when they say more than the sentence does.
  const more = /refused that token/i.test(detail) ? '' : ` (${detail})`;
  showGate(`That token was not accepted${more}. Check the variable fwa serve named when it started.`, true);
}

const CHANNEL = `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/v${client.CLIENT_PROTOCOL_VERSION}/channel`;
/** One for the life of the page: the views hold it, and a token given again is given to it. */
let api: ChannelApi | undefined;
let shown: { readonly page: Page; readonly info: client.SessionInfo } | undefined;
/** Raised by each start, so that a retry of an earlier one does nothing. */
let attempt = 0;

async function begin(token: string, waitMs: number): Promise<void> {
  attempt += 1;
  const mine = attempt;
  api ??= new ChannelApi(CHANNEL, token, refused);
  api.useToken(token);
  try {
    const info = await api.session();
    if (mine !== attempt) return;
    if (shown !== undefined && (shown.info.main !== info.main || shown.info.directory !== info.directory)) {
      // Another session is served now: what the page holds is of the one before.
      location.reload();
      return;
    }
    showScreen('App');
    problem.textContent = '';
    if (shown === undefined) shown = { page: new Page(api, info), info };
    shown.page.start();
  } catch (cause) {
    if (mine !== attempt) return;
    // A refused token has already been dealt with, by `refused`.
    if (cause instanceof ApiError && cause.refusal === 'Unauthorized') return;
    if (cause instanceof ApiError) {
      // The server answered, and what it said will not change by asking again.
      showGate(`The session cannot be opened: ${message(cause)}`, false);
      return;
    }
    showGate(`Cannot reach the server. Trying again in ${Math.round(waitMs / 1000)} s.`, false);
    setTimeout(() => {
      if (mine === attempt) void begin(token, Math.min(waitMs * 2, MOST_RETRY_MS));
    }, waitMs);
  }
}

need('#gate-form', HTMLFormElement).addEventListener('submit', (event) => {
  event.preventDefault();
  const token = tokenInput.value.trim();
  if (token === '') return;
  sessionStorage.setItem(TOKEN_KEY, token);
  void begin(token, FIRST_RETRY_MS);
});

const token = takeToken();
if (token === undefined) {
  showGate('', false);
} else {
  void begin(token, FIRST_RETRY_MS);
}
