// What the parts of the page are given by it (design 32.3): the session, the
// open agent's conversation as its events have folded, and the page's own ways
// to move and to speak. A part draws; it holds nothing that a reload loses.

import type { ActorId, DirectoryState } from '@fwa/core';
import type { client } from '@fwa/codec';
import type { Announcer, HoverCard, StateKind } from '@fwa/design';
import type { Centre } from '../../pure/route.ts';
import type { ConversationView } from '../../pure/view.ts';
import type { ClientApi } from '../api.ts';

export interface ViewContext {
  readonly api: ClientApi;
  readonly info: client.SessionInfo;
  readonly announcer: Announcer;
  /** The one hover card of the page: agents' facts on rows, crumbs and links. */
  readonly card: HoverCard;
  /** The session's graph, as followed. */
  readonly graph: () => DirectoryState;
  /** The open agent's conversation. */
  readonly view: () => ConversationView;
  /** Opens an agent on a centre tab (its chat when none is named), as a step the browser's Back returns from. */
  readonly open: (conversation: ActorId, centre?: Centre) => void;
  /** Says something in the status bar; a problem is said at once too. */
  readonly say: (text: string, problem: boolean) => void;
  /** Aborted when the page ends: what a view opened, such as a dialog, ends with it. */
  readonly lifetime: AbortSignal;
}

/** A centre tab's content, drawn into its panel. `show` is called when the tab is chosen, `update` when the open conversation's events change. */
export interface LazyView {
  readonly show: () => void;
  readonly update: () => void;
}

export function need<T extends Element>(selector: string, type: { new (): T }): T {
  const found = document.querySelector(selector);
  if (!(found instanceof type)) throw new Error(`the page has no ${selector}`);
  return found;
}

export function message(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** What the page calls a conversation: an agent by its name, the session's own log (the directory's) "Session log". */
export function conversationName(info: { readonly directory: string }, id: string): string {
  return id === info.directory ? 'Session log' : id;
}

/** The dot of an agent's or a node's state. States are the agents' own words, so they are matched loosely. */
export function stateKind(state: string): StateKind {
  if (/fail|denied|error/i.test(state)) return 'fail';
  if (/cancel|stop/i.test(state)) return 'idle';
  if (/complete|succe|done|finish/i.test(state)) return 'ok';
  if (/wait|block|pending|ready/i.test(state)) return 'wait';
  if (/run|work|start|prepar/i.test(state)) return 'run';
  return 'idle';
}

/** A limit a reader can be shown: a bound that is set, not the "no limit" the session gives as a huge number. */
export function limited(limit: number): boolean {
  return limit > 0 && limit < 2 ** 50;
}

/**
 * What each agent is, as last read: for the hover cards, the context ring and
 * the usage popover. A read is asked for at most once at a time per agent;
 * whoever asked is told when it comes.
 */
export class AgentCache {
  private readonly api: ClientApi;
  private readonly held = new Map<string, client.AgentInfo>();
  private readonly reading = new Map<string, Promise<client.AgentInfo | undefined>>();

  constructor(api: ClientApi) {
    this.api = api;
  }

  get(id: ActorId): client.AgentInfo | undefined {
    return this.held.get(id);
  }

  /** Reads the agent afresh; undefined when it cannot be read, which says nothing more than the cards do without it. */
  read(id: ActorId): Promise<client.AgentInfo | undefined> {
    const going = this.reading.get(id);
    if (going !== undefined) return going;
    const made = this.api.agent(id).then(
      (info) => {
        this.held.set(id, info);
        return info;
      },
      () => undefined,
    );
    this.reading.set(id, made);
    void made.finally(() => this.reading.delete(id));
    return made;
  }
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
