// The page's address (design 32.3, UI6): which agent is open, which centre
// tab shows, and the run the panel shows, in the fragment, so that each has a
// URL of its own and Back and Forward move between them.
//
//   #agent/<id>                    the agent's chat
//   #agent/<id>/diff/<path>        a diff tab
//   #agent/<id>/file/<path>        a file tab
//   #agent/<id>/graph | logs | traces | metrics
//   #panel/run/<key>               the bottom panel on one run
//
// Addresses of the earlier page, `#c=<conversation>&v=<view>`, still open.

export const CENTRE_VIEWS = ['Graph', 'Logs', 'Traces', 'Metrics', 'Decisions'] as const;

/** A centre tab with no subject of its own: opened from "+" (Open view) or the palette. */
export type CentreViewName = (typeof CENTRE_VIEWS)[number];

export type Centre = { readonly kind: 'Chat' } | { readonly kind: 'Diff'; readonly path: string } | { readonly kind: 'File'; readonly path: string } | { readonly kind: CentreViewName };

export const CHAT: Centre = { kind: 'Chat' };

export interface Route {
  /** The agent whose chat and workspace are open; none leaves the page's choice. */
  readonly conversation: string | undefined;
  readonly centre: Centre;
  /** The key of the run the panel opens on. */
  readonly run: string | undefined;
}

function decoded(text: string): string | undefined {
  try {
    return decodeURIComponent(text.replace(/\+/g, ' '));
  } catch {
    return undefined;
  }
}

function viewNamed(word: string): CentreViewName | undefined {
  return CENTRE_VIEWS.find((name) => name.toLowerCase() === word.toLowerCase());
}

/** The earlier page's `#c=…&v=…`: its Graph, Logs, Traces and Metrics open as centre tabs; its other views open the chat. */
function parseLegacy(body: string): Route {
  let conversation: string | undefined;
  let centre: Centre = CHAT;
  for (const pair of body.split('&')) {
    const at = pair.indexOf('=');
    if (at < 0) continue;
    const key = pair.slice(0, at);
    const value = decoded(pair.slice(at + 1));
    if (value === undefined) continue;
    if (key === 'c' && value !== '') conversation = value;
    if (key === 'v') {
      const view = viewNamed(value);
      centre = view === undefined ? CHAT : { kind: view };
    }
  }
  return { conversation, centre, run: undefined };
}

/** The route a fragment names, with or without its `#`. What it does not name, or names wrongly, is left to the page. */
export function parseRoute(fragment: string): Route {
  const body = fragment.startsWith('#') ? fragment.slice(1) : fragment;
  if (body.startsWith('c=') || body.includes('&v=') || body.startsWith('v=')) return parseLegacy(body);
  const parts = body.split('/');
  const none: Route = { conversation: undefined, centre: CHAT, run: undefined };
  if (parts[0] === 'panel' && parts[1] === 'run' && parts.length > 2) {
    const key = decoded(parts.slice(2).join('/'));
    return key === undefined || key === '' ? none : { ...none, run: key };
  }
  if (parts[0] !== 'agent' || parts[1] === undefined) return none;
  const conversation = decoded(parts[1]);
  if (conversation === undefined || conversation === '') return none;
  const [what, ...rest] = parts.slice(2);
  if (what === undefined || what === '') return { ...none, conversation };
  if ((what === 'diff' || what === 'file') && rest.length > 0) {
    const segments = rest.map(decoded);
    if (segments.some((segment) => segment === undefined)) return { ...none, conversation };
    const path = `/${segments.join('/')}`.replace(/^\/\//, '/');
    return { ...none, conversation, centre: { kind: what === 'diff' ? 'Diff' : 'File', path } };
  }
  const view = viewNamed(what);
  return { ...none, conversation, centre: view === undefined ? CHAT : { kind: view } };
}

function pathPart(path: string): string {
  return path
    .replace(/^\/+/, '')
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

/** The fragment, with its `#`, for an agent and a centre tab. */
export function formatRoute(route: { readonly conversation: string; readonly centre: Centre }): string {
  const agent = `#agent/${encodeURIComponent(route.conversation)}`;
  switch (route.centre.kind) {
    case 'Chat':
      return agent;
    case 'Diff':
      return `${agent}/diff/${pathPart(route.centre.path)}`;
    case 'File':
      return `${agent}/file/${pathPart(route.centre.path)}`;
    default:
      return `${agent}/${route.centre.kind.toLowerCase()}`;
  }
}

/** The fragment for the panel on one run. */
export function formatRunRoute(key: string): string {
  return `#panel/run/${encodeURIComponent(key)}`;
}

/** A centre tab's id: one tab per diff, per file and per view. */
export function centreId(centre: Centre): string {
  switch (centre.kind) {
    case 'Chat':
      return 'chat';
    case 'Diff':
      return `diff:${centre.path}`;
    case 'File':
      return `file:${centre.path}`;
    default:
      return centre.kind.toLowerCase();
  }
}

/** The centre tab an id names, the inverse of `centreId`. */
export function centreOf(id: string): Centre {
  if (id.startsWith('diff:')) return { kind: 'Diff', path: id.slice(5) };
  if (id.startsWith('file:')) return { kind: 'File', path: id.slice(5) };
  const view = viewNamed(id);
  return view === undefined ? CHAT : { kind: view };
}

/** The label of a centre tab: the agent for the chat, the file's name for a diff or a file, the view's name. */
export function centreLabel(centre: Centre, agent: string): string {
  switch (centre.kind) {
    case 'Chat':
      return agent;
    case 'Diff':
    case 'File':
      return centre.path.slice(centre.path.lastIndexOf('/') + 1) || centre.path;
    default:
      return centre.kind;
  }
}
