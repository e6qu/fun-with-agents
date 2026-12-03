// The page's address (design 32.3, UI6): which conversation is open and which
// of its views, in the fragment, so that each has a URL of its own and back
// and forward move between them. `#c=<conversation>&v=<view>`; an address
// with no view opens the conversation.
//
// Turns, Logs, Traces and Metrics are four parts of one tab, Activity, but
// each keeps its own address, so that a reload, Back and Forward and links
// made before they were grouped open the same part. `v=activity` opens its
// first part.

export const VIEWS = ['Conversation', 'Details', 'Graph', 'Files', 'Terminal', 'Turns', 'Logs', 'Traces', 'Metrics'] as const;

export type ViewName = (typeof VIEWS)[number];

/** The parts of the Activity tab, in the order of its tabs. */
export const ACTIVITY_VIEWS = ['Turns', 'Logs', 'Traces', 'Metrics'] as const;

export type ActivityView = (typeof ACTIVITY_VIEWS)[number];

/** The views that have a tab of their own in the page's first row of tabs. */
export type TopView = Exclude<ViewName, ActivityView> | 'Activity';

export function isActivityView(view: ViewName): view is ActivityView {
  return view === 'Turns' || view === 'Logs' || view === 'Traces' || view === 'Metrics';
}

/** The tab of the first row a view is shown under. */
export function topView(view: ViewName): TopView {
  return isActivityView(view) ? 'Activity' : view;
}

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
    if (key === 'v') view = value.toLowerCase() === 'activity' ? ACTIVITY_VIEWS[0] : (VIEWS.find((name) => name.toLowerCase() === value.toLowerCase()) ?? 'Conversation');
  }
  return { conversation, view };
}

/** The fragment, with its `#`, for a route. The conversation's own view is the default and is not written. */
export function formatRoute(route: { readonly conversation: string; readonly view: ViewName }): string {
  const view = route.view === 'Conversation' ? '' : `&v=${route.view.toLowerCase()}`;
  return `#c=${encodeURIComponent(route.conversation)}${view}`;
}
