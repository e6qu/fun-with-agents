// The page's address (design 32.3, UI6): which conversation is open and which
// of its views, in the fragment, so that each has a URL of its own and back
// and forward move between them. `#c=<conversation>&v=<view>`; an address
// with no view opens the conversation.

export const VIEWS = ['Conversation', 'Details', 'Graph', 'Files', 'Terminal', 'Turns', 'Logs', 'Traces', 'Metrics'] as const;

export type ViewName = (typeof VIEWS)[number];

export interface Route {
  readonly conversation: string | undefined;
  readonly view: ViewName;
}

function decoded(text: string): string | undefined {
  try {
    return decodeURIComponent(text.replace(/\+/g, ' '));
  } catch {
    return undefined;
  }
}

/** The route a fragment names, with or without its `#`. What it does not name, or names wrongly, is left to the page. */
export function parseRoute(fragment: string): Route {
  const body = fragment.startsWith('#') ? fragment.slice(1) : fragment;
  let conversation: string | undefined;
  let view: ViewName = 'Conversation';
  for (const pair of body.split('&')) {
    const at = pair.indexOf('=');
    if (at < 0) continue;
    const key = pair.slice(0, at);
    const value = decoded(pair.slice(at + 1));
    if (value === undefined) continue;
    if (key === 'c' && value !== '') conversation = value;
    if (key === 'v') view = VIEWS.find((name) => name.toLowerCase() === value.toLowerCase()) ?? 'Conversation';
  }
  return { conversation, view };
}

/** The fragment, with its `#`, for a route. The conversation's own view is the default and is not written. */
export function formatRoute(route: { readonly conversation: string; readonly view: ViewName }): string {
  const view = route.view === 'Conversation' ? '' : `&v=${route.view.toLowerCase()}`;
  return `#c=${encodeURIComponent(route.conversation)}${view}`;
}
