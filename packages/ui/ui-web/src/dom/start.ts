// Starting the web client (design 21.4): the token, the gate, and the views
// over a session's api. Each host's page says how its session is reached and
// starts the client with that: a server's page over the server's channel
// (`main.ts`), the Cloudflare host's over its agent Worker's socket.
//
// A host that cannot be reached is tried again with the token the tab holds;
// a host that refuses the token, at the start or later, has the page ask for
// it again and say why.
//
// A server of many sessions (design 32.6) serves each at /sessions/<name>/,
// and at / its home: the list of its sessions.

import type { client } from '@fwa/codec';
import { Announcer, el, themeButton } from '@fwa/design';
import { ApiError } from './api.ts';
import type { ClientApi } from './api.ts';
import { HttpHome } from './home-api.ts';
import { Page, message, need, preparePage, showScreen } from './page.ts';
import { SessionsView } from './sessions.ts';

const TOKEN_KEY = 'fwa.token';
/** The first wait before a host that could not be reached is tried again; each failure doubles it, up to the most. */
const FIRST_RETRY_MS = 1000;
const MOST_RETRY_MS = 30_000;

/** A session's api as the page holds it, for the life of the page: a token given again is given to it. */
export interface SessionApi extends ClientApi {
  /** The token the next connection presents. A connection that is open keeps the one it presented. */
  readonly useToken: (token: string) => void;
}

/** What a host's page starts the client with. */
export interface WebClientStart {
  /** The session the page's address names, on a host of many; none at /, which is either a server of one or a home. */
  readonly session: string | undefined;
  /** Whether the host has a home at /, the list of its sessions (32.6): a session's page then offers the way to it. */
  readonly home: boolean;
  /**
   * What the page opens: a session, through the api made with the first
   * token (and told each time the host refuses one), or nothing, and why.
   */
  readonly opens: { readonly kind: 'Session'; readonly connect: (token: string, refused: (detail: string) => void) => SessionApi } | { readonly kind: 'Nothing'; readonly why: string };
  /** Where the right token is, as the gate says it when one was refused. */
  readonly tokenSource: string;
}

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

/** Starts the web client in this page. Called once, by the page's entry module. */
export function startWebClient(start: WebClientStart): void {
  const gate = need('#gate', HTMLElement);
  const problem = need('#gate-problem', HTMLElement);
  const tokenInput = need('#gate-token', HTMLInputElement);

  preparePage();

  /** The token the page holds now: the home is asked with it, as the session is. */
  let currentToken = '';
  let homeScreen: HTMLElement | undefined;
  /** One for the life of the page: the views hold it, and a token given again is given to it. */
  let api: SessionApi | undefined;
  let shown: { readonly page: Page; readonly info: client.SessionInfo } | undefined;
  /** Raised by each start, so that a retry of an earlier one does nothing. */
  let attempt = 0;

  /** Shows the gate, with the focus in its field unless the reader is already in the gate (A14). */
  const showGate = (text: string, tokenRefused: boolean): void => {
    if (homeScreen !== undefined) homeScreen.hidden = true;
    showScreen('Gate');
    problem.textContent = text;
    // The field is marked wrong only when the token was what was refused; the problem line describes it either way.
    if (tokenRefused) tokenInput.setAttribute('aria-invalid', 'true');
    else tokenInput.removeAttribute('aria-invalid');
    if (!gate.contains(document.activeElement)) tokenInput.focus();
  };

  /** The host refused the token: it is forgotten, and asked for again. Whatever was trying is over. */
  const refused = (detail: string): void => {
    attempt += 1;
    sessionStorage.removeItem(TOKEN_KEY);
    // The host's own words are added only when they say more than the sentence does.
    const more = /refused that token/i.test(detail) ? '' : ` (${detail})`;
    showGate(`Wrong token${more}. ${start.tokenSource}`, true);
  };

  /** The home page: the server's sessions, full width, with nothing of any one of them. */
  const showHome = (homeApi: HttpHome, home: client.Home): void => {
    if (homeScreen === undefined) {
      const announcer = new Announcer();
      // The home screen is made once and kept: it ends with the document.
      const view = new SessionsView(homeApi, { say: (text, problem) => announcer.say(text, problem ? 'assertive' : 'polite'), lifetime: new AbortController().signal });
      homeScreen = el(
        'main',
        { id: 'home', class: 'home' },
        el('header', { class: 'home-top' }, el('h1', { class: 'home-title', tabindex: '-1' }, 'fun-with-agents'), el('span', { class: 'theme-slot' }, themeButton())),
        view.element,
      );
      document.body.append(homeScreen, announcer.element);
      view.show(home);
    }
    gate.hidden = true;
    need('#app', HTMLElement).hidden = true;
    homeScreen.hidden = false;
    problem.textContent = '';
    document.title = 'Sessions · fun-with-agents';
    if (!homeScreen.contains(document.activeElement)) homeScreen.querySelector<HTMLElement>('.home-title')?.focus();
  };

  const begin = async (token: string, waitMs: number): Promise<void> => {
    attempt += 1;
    const mine = attempt;
    currentToken = token;
    const retry = (): void => {
      showGate(`Reconnecting in ${Math.round(waitMs / 1000)} s`, false);
      setTimeout(() => {
        if (mine === attempt) void begin(token, Math.min(waitMs * 2, MOST_RETRY_MS));
      }, waitMs);
    };
    if (start.session === undefined && start.home) {
      // At / of a server of many sessions: its home, and no session of its own.
      const homeApi = new HttpHome(() => currentToken, undefined);
      try {
        const home = await homeApi.home();
        if (mine === attempt) showHome(homeApi, home);
      } catch (cause) {
        if (mine !== attempt) return;
        if (cause instanceof ApiError && cause.refusal === 'Unauthorized') {
          refused(cause.message);
          return;
        }
        if (cause instanceof ApiError) {
          showGate(`Couldn't read the sessions: ${message(cause)}`, false);
          return;
        }
        retry();
      }
      return;
    }
    if (start.opens.kind === 'Nothing') {
      showGate(start.opens.why, false);
      return;
    }
    api ??= start.opens.connect(token, refused);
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
      if (shown === undefined) shown = { page: new Page(api, info, start.home && start.session !== undefined ? { home: new HttpHome(() => currentToken, start.session) } : {}), info };
      shown.page.start();
    } catch (cause) {
      if (mine !== attempt) return;
      // A refused token has already been dealt with, by `refused`.
      if (cause instanceof ApiError && cause.refusal === 'Unauthorized') return;
      if (cause instanceof ApiError) {
        // The host answered, and what it said will not change by asking again.
        showGate(`Couldn't open session: ${message(cause)}`, false);
        return;
      }
      retry();
    }
  };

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
}
