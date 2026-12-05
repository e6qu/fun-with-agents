// The Sessions side bar (design 32.6): the sessions this server or this
// browser keeps, the workspaces they share, and the pins on either. Opening a
// session goes to its page; a new session or workspace is named in a dialog.
// A host that keeps one session has no home, and the view is not offered.

import type { client } from '@fwa/codec';
import { el, iconButton, keepFocus, openDialog, sideBar } from '@fwa/design';
import { homeGroups, sessionMeta } from '../pure/home.ts';
import type { WorkspaceGroup } from '../pure/home.ts';

/** What a page knows of the home it is part of. */
export interface HomeApi {
  /** The sessions and workspaces as they are now. */
  readonly home: () => Promise<client.Home>;
  /** Makes a session or a workspace, or pins one; refused with the reason, never thrown, when it cannot be done. */
  readonly ask: (request: client.HomeRequest) => Promise<client.HomeAnswer>;
  /** Goes to a session's page. */
  readonly open: (name: string) => void;
  /** The session this page shows, if it shows one. */
  readonly current: string | undefined;
  /** The page that lists the sessions alone, where a phone, which has no side bar beside the chat, goes for them. */
  readonly homeAddress: string;
}

export interface SessionsHooks {
  /** Says something to the reader: in the status line, and to a screen reader. */
  readonly say: (text: string, problem: boolean) => void;
}

function problemOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** A dialog's name field, in which Enter does what Create does, as in a form. */
function enterCreates(field: HTMLInputElement): HTMLInputElement {
  field.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.isComposing) return;
    event.preventDefault();
    field.closest('dialog')?.querySelector<HTMLButtonElement>('[data-value="create"]')?.click();
  });
  return field;
}

export class SessionsView {
  readonly element: HTMLElement;
  private readonly body = el('div', { class: 'sessions-body' });
  private readonly homeApi: HomeApi;
  private readonly hooks: SessionsHooks;
  private home: client.Home | undefined;
  private generation = 0;
  private focusWanted = false;

  /** Where the page that lists the sessions alone is. */
  get homeAddress(): string {
    return this.homeApi.homeAddress;
  }

  constructor(homeApi: HomeApi, hooks: SessionsHooks) {
    this.homeApi = homeApi;
    this.hooks = hooks;
    const tools = [
      iconButton('plus', 'New session…', { onClick: () => void this.newSession(), attributes: { id: 'sessions-new' } }),
      iconButton('workspace', 'New workspace…', { onClick: () => void this.newWorkspace(), attributes: { id: 'workspaces-new' } }),
      iconButton('refresh', 'Refresh sessions', { onClick: () => this.refresh(), attributes: { id: 'sessions-refresh' } }),
    ];
    // One group: the head puts its title and what follows it at either end.
    this.element = sideBar({ title: 'Sessions', tools: [el('span', { class: 'sessions-tools' }, ...tools)], body: [this.body], attributes: { id: 'view-sessions' } });
    this.body.append(el('p', { class: 'fwa-side-empty' }, 'Loading…'));
  }

  /** Puts the focus on the session this page shows, or else on the first thing that can take it. */
  focus(): void {
    // Before the first answer there is only the tools: the row is focused once it is drawn.
    if (this.home === undefined) this.focusWanted = true;
    const target = this.body.querySelector<HTMLElement>('[aria-current="page"]') ?? this.element.querySelector<HTMLElement>('button:not([hidden])');
    target?.focus();
  }

  /** Draws a home already read. */
  show(home: client.Home): void {
    this.generation += 1;
    this.draw(home);
  }

  /** Reads the home afresh and draws it. */
  refresh(): void {
    this.generation += 1;
    const generation = this.generation;
    this.homeApi.home().then(
      (home) => {
        if (generation === this.generation) this.draw(home);
      },
      (cause: unknown) => {
        if (generation !== this.generation) return;
        keepFocus(this.body, () => this.body.replaceChildren(el('p', { class: 'fwa-side-empty' }, `Couldn't read sessions: ${problemOf(cause)}`)));
      },
    );
  }

  private draw(home: client.Home): void {
    this.home = home;
    const groups = homeGroups(home);
    const now = Date.now();
    const parts: HTMLElement[] = [];
    const pinned = [...groups.pinnedWorkspaces.map((group) => this.workspaceItem(group, now)), ...groups.pinnedSessions.map((entry) => this.sessionItem(entry, now, true))];
    if (pinned.length > 0) parts.push(this.section('sessions-pinned', 'Pinned', pinned));
    if (home.workspaces.kind === 'Offered' && groups.workspaces.length > 0) parts.push(this.section('sessions-workspaces', 'Workspaces', groups.workspaces.map((group) => this.workspaceItem(group, now))));
    parts.push(this.section('sessions-all', 'Sessions', groups.sessions.map((entry) => this.sessionItem(entry, now, false)), 'No sessions yet'));
    keepFocus(this.body, () => this.body.replaceChildren(...parts));
    const workspaceButton = this.element.querySelector<HTMLButtonElement>('#workspaces-new');
    if (workspaceButton !== null) workspaceButton.hidden = home.workspaces.kind !== 'Offered';
    if (this.focusWanted && this.element.contains(document.activeElement)) {
      this.focusWanted = false;
      this.body.querySelector<HTMLElement>('[aria-current="page"]')?.focus();
    }
  }

  private section(id: string, title: string, items: readonly HTMLElement[], empty?: string): HTMLElement {
    const headingId = `${id}-title`;
    const list = items.length > 0 ? el('ul', { class: 'fwa-rows sessions-list', 'aria-labelledby': headingId }, ...items) : el('p', { class: 'fwa-side-empty' }, empty ?? '');
    return el('section', { id, class: 'sessions-section', 'aria-labelledby': headingId }, el('h3', { id: headingId, class: 'sessions-heading' }, title), list);
  }

  private pinButton(target: client.PinTarget, pinned: boolean): HTMLElement {
    const what = target.kind === 'Workspace' ? `workspace ${target.name}` : target.name;
    const pin = iconButton('pin', pinned ? `Unpin ${what}` : `Pin ${what}`, {
      onClick: () => void this.run({ kind: 'Pin', target, pinned: !pinned }, pinned ? `Unpinned ${what}` : `Pinned ${what}`),
      attributes: { 'aria-pressed': String(pinned), 'data-key': `pin:${target.kind}:${target.name}` },
    });
    if (pinned) pin.classList.add('is-pinned');
    return pin;
  }

  /** A session's row: its name and how it stands, opening it; and its pin. `withPlace` names its workspace, when it is listed away from it. */
  private sessionItem(entry: client.HomeSession, now: number, withPlace: boolean): HTMLElement {
    const current = entry.name === this.homeApi.current;
    const meta = sessionMeta(entry, now) + (withPlace && entry.workspace.kind === 'Some' ? ` · in ${entry.workspace.value}` : '');
    const open = el(
      'button',
      { type: 'button', class: 'fwa-row-main session-open', 'data-key': `session:${entry.name}`, ...(current ? { 'aria-current': 'page' } : {}) },
      el('span', { class: 'session-lines' }, el('span', { class: 'fwa-row-name' }, entry.name), entry.title === '' ? '' : el('span', { class: 'session-title' }, entry.title), el('span', { class: 'fwa-row-dir' }, meta)),
    );
    open.addEventListener('click', () => {
      if (!current) this.homeApi.open(entry.name);
    });
    return el('li', { class: `fwa-row session-row${current ? ' is-current' : ''}`, 'data-session': entry.name }, open, el('span', { class: 'fwa-row-actions' }, this.pinButton({ kind: 'Session', name: entry.name }, entry.pinned)));
  }

  private workspaceItem(group: WorkspaceGroup, now: number): HTMLElement {
    const { workspace, sessions } = group;
    const head = el(
      'div',
      { class: 'fwa-row workspace-row' },
      el('span', { class: 'workspace-name' }, el('span', { class: 'fwa-row-name' }, workspace.name), el('span', { class: 'fwa-row-dir' }, `${workspace.running ? 'running' : 'stopped'} · ${sessions.length === 1 ? '1 session' : `${sessions.length} sessions`}`)),
      el(
        'span',
        { class: 'fwa-row-actions' },
        iconButton('plus', `New session in ${workspace.name}…`, { onClick: () => void this.newSession(workspace.name), attributes: { 'data-key': `new-in:${workspace.name}` } }),
        this.pinButton({ kind: 'Workspace', name: workspace.name }, workspace.pinned),
      ),
    );
    const inside = sessions.length > 0 ? el('ul', { class: 'fwa-rows sessions-list workspace-sessions', 'aria-label': `Sessions in ${workspace.name}` }, ...sessions.map((entry) => this.sessionItem(entry, now, false))) : '';
    return el('li', { class: 'workspace-item', 'data-workspace': workspace.name }, head, inside);
  }

  /** Asks the home, says what came of it, and draws the home it answers with. Returns whether it was done. */
  private async run(request: client.HomeRequest, done: string): Promise<boolean> {
    try {
      const answer = await this.homeApi.ask(request);
      if (answer.kind === 'Refused') {
        this.hooks.say(answer.reason, true);
        return false;
      }
      this.generation += 1;
      this.draw(answer.home);
      this.hooks.say(done, false);
      return true;
    } catch (cause) {
      this.hooks.say(`Couldn't change sessions: ${problemOf(cause)}`, true);
      return false;
    }
  }

  private async newSession(workspace?: string): Promise<void> {
    const name = el('input', { id: 'new-session-name', class: 'fwa-input', type: 'text', autocomplete: 'off', spellcheck: 'false', required: 'true', maxlength: '64', 'aria-describedby': 'new-session-help' });
    const offered = this.home?.workspaces.kind === 'Offered' ? this.home.workspaces.workspaces : [];
    const place = el(
      'select',
      { id: 'new-session-workspace', class: 'fwa-select' },
      el('option', { value: '' }, 'Its own sandbox'),
      ...offered.map((entry) => el('option', { value: entry.name, ...(entry.name === workspace ? { selected: 'true' } : {}) }, `Workspace ${entry.name}`)),
    );
    const body = [
      el('div', { class: 'fwa-field' }, el('label', { for: 'new-session-name', class: 'fwa-field-label' }, 'Name'), name, el('p', { id: 'new-session-help', class: 'fwa-field-help' }, 'Letters, digits, - and _.')),
      ...(offered.length > 0 ? [el('div', { class: 'fwa-field' }, el('label', { for: 'new-session-workspace', class: 'fwa-field-label' }, 'Where'), place)] : []),
    ];
    const chosen = await openDialog({ title: 'New session', body, field: enterCreates(name), actions: [{ label: 'Cancel', value: 'cancel' }, { label: 'Create', value: 'create', variant: 'primary' }] });
    if (chosen !== 'create') return;
    const named = name.value.trim();
    const where = place.value;
    const made = await this.run({ kind: 'NewSession', name: named, workspace: where === '' ? { kind: 'None' } : { kind: 'Some', value: where } }, `Made session ${named}`);
    if (made) this.homeApi.open(named);
  }

  private async newWorkspace(): Promise<void> {
    const name = el('input', { id: 'new-workspace-name', class: 'fwa-input', type: 'text', autocomplete: 'off', spellcheck: 'false', required: 'true', maxlength: '64', 'aria-describedby': 'new-workspace-help' });
    const body = [el('div', { class: 'fwa-field' }, el('label', { for: 'new-workspace-name', class: 'fwa-field-label' }, 'Name'), name, el('p', { id: 'new-workspace-help', class: 'fwa-field-help' }, 'One working tree that its sessions share.'))];
    const chosen = await openDialog({ title: 'New workspace', body, field: enterCreates(name), actions: [{ label: 'Cancel', value: 'cancel' }, { label: 'Create', value: 'create', variant: 'primary' }] });
    if (chosen !== 'create') return;
    const named = name.value.trim();
    await this.run({ kind: 'NewWorkspace', name: named }, `Made workspace ${named}`);
  }
}
