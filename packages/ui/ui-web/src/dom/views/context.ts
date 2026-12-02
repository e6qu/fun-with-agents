// What the views that are loaded on first use (design 32.3) are given by the
// page: the session, the open conversation as its events have folded, and
// the page's own ways to move and to speak. A view draws; it holds nothing
// that a reload loses.

import type { ActorId, DirectoryState } from '@fwa/core';
import type { client } from '@fwa/codec';
import type { Announcer } from '@fwa/design';
import type { ViewName } from '../../pure/route.ts';
import type { ConversationView } from '../../pure/view.ts';
import type { ClientApi } from '../api.ts';

export interface ViewContext {
  readonly api: ClientApi;
  readonly info: client.SessionInfo;
  readonly announcer: Announcer;
  /** The session's graph, as followed. */
  readonly graph: () => DirectoryState;
  /** The open conversation's view. */
  readonly view: () => ConversationView;
  /** Opens a conversation in one of its views, as a step the browser's Back returns from, with the focus on its title. */
  readonly open: (conversation: ActorId, view: ViewName) => void;
  /** Says something about the open conversation in the status line. */
  readonly say: (text: string, problem: boolean) => void;
}

/** A view drawn into its tab panel. `show` is called when its tab opens or the conversation changes under it, `update` when the open conversation's events change. */
export interface LazyView {
  readonly show: () => void;
  readonly update: () => void;
}

export function message(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** Reads a conversation's events from the start, page by page, up to `limit` events. */
export async function readAll(api: ClientApi, conversation: ActorId, limit: number): Promise<readonly client.ConversationEvent[]> {
  const events: client.ConversationEvent[] = [];
  for (;;) {
    const page = await api.page(conversation, events.length, Math.min(500, limit - events.length));
    events.push(...page.events);
    if (page.events.length === 0 || events.length >= page.end || events.length >= limit) return events;
  }
}
