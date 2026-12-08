// The bottom panel (DESIGN 32.5): the open agent's runs, one tab per command
// with every run of it stacked, and the reader's own shells, which run in
// main's tree and are never sent to the agent. Ctrl+` opens a shell and moves
// the focus to it, moves the focus back to it when the panel is open, and
// closes the panel from inside it, the focus going back where it was.

import { client } from '@fwa/codec';
import { RunView, ShellView, TabStrip, el, icon, iconButton, openDialog, panelBar } from '@fwa/design';
import type { EndTone, RunEntry, StateKind, StripTab } from '@fwa/design';
import { describeRunEnd, groupRuns, splitRunOutput, terminalRuns } from '../pure/terminal.ts';
import type { RunEnd, RunGroup, TerminalRun } from '../pure/terminal.ts';
import { EMPTY_TERMINALS, announceEnd, cannotOpen, commandHistory, enterLine, newTerminalName, nextLine, openTerminals, readTerminals, runningRun, shellRows, stepHistory, userPrompt } from '../pure/terminals.ts';
import type { HistoryPlace, TerminalsState, UserTerminal } from '../pure/terminals.ts';
import type { ConversationView } from '../pure/view.ts';
import { message, need } from './views/context.ts';
import type { ViewContext } from './views/context.ts';

export interface PanelHooks {
  /** Go to call: the run's tool line in the chat. */
  readonly goToCall: (key: string) => void;
  /** The runs not seen yet, or what runs, changed: the badges and the status bar follow. */
  readonly changed: () => void;
  /** Where the focus goes when the panel closes and nothing else had it. */
  readonly back: () => void;
  /** The panel opens or takes the focus: on a phone, its surface is shown. */
  readonly showing: () => void;
  /** The panel closed: on a phone, the surface shown before it comes back. */
  readonly closed: () => void;
}

type Shown = { readonly kind: 'Run'; readonly group: string } | { readonly kind: 'Shell'; readonly terminal: number };

const RETRY_MS = 2000;

function endTone(end: RunEnd): EndTone {
  switch (end.kind) {
    case 'Running':
      return 'run';
    case 'Succeeded':
      return 'ok';
    case 'Failed':
    case 'Denied':
      return 'fail';
    case 'OutcomeUnknown':
      return 'warn';
  }
}

const TONE_STATES: { readonly [tone in EndTone]: StateKind } = { run: 'run', ok: 'ok', fail: 'fail', warn: 'wait' };

/** A short, stable id for a group's tab, from its key (which holds the whole command). */
function slug(key: string): string {
  let hash = 5381;
  for (let at = 0; at < key.length; at += 1) hash = ((hash * 33) ^ key.charCodeAt(at)) >>> 0;
  return hash.toString(36);
}

function prompt(run: TerminalRun): string {
  return run.language === 'Shell' ? `$ ${run.source}` : `${run.language.toLowerCase()}> ${run.source}`;
}

interface Shell {
  readonly view: ShellView;
  place: HistoryPlace;
  queue: readonly string[];
  starting: boolean;
  stopping: boolean;
}

export class Panel {
  private readonly context: ViewContext;
  private readonly hooks: PanelHooks;
  private readonly app = need('#app', HTMLElement);
  private readonly element = need('#panel', HTMLElement);
  private readonly runStrip: TabStrip;
  private readonly shellStrip: TabStrip;
  private readonly runPanel = el('section', { id: 'run-panel', class: 'fwa-term-panel', role: 'tabpanel', tabindex: '-1' });
  private readonly shellPanel = el('section', { id: 'shell-panel', class: 'fwa-term-panel', role: 'tabpanel', tabindex: '-1' });
  private readonly problem = el('p', { class: 'panel-problem', role: 'status' });
  private readonly runView: RunView;
  private readonly maxButton: HTMLButtonElement;
  private groups: readonly RunGroup[] = [];
  private agent = '';
  private shown: Shown | undefined;
  private highlight: string | undefined;
  private readonly pinned = new Set<string>();
  private readonly seen = new Set<string>();
  private caughtUp = false;
  private returnTo: HTMLElement | undefined;
  // The reader's shells.
  private state: TerminalsState = EMPTY_TERMINALS;
  private readonly shells = new Map<number, Shell>();
  private failure: string | undefined;
  private refreshing: Promise<void> | undefined;
  private again = false;
  private readonly waiting = new Set<string>();
  private readonly toAnnounce = new Set<string>();
  private started = false;

  constructor(context: ViewContext, hooks: PanelHooks) {
    this.context = context;
    this.hooks = hooks;
    this.runView = new RunView({
      onGoToCall: (key) => {
        if (key !== '') hooks.goToCall(key);
      },
      onPin: () => {
        if (this.shown?.kind !== 'Run') return;
        const group = this.shown.group;
        if (this.pinned.has(group)) this.pinned.delete(group);
        else this.pinned.add(group);
        this.draw();
      },
      onCopy: (text) => {
        navigator.clipboard.writeText(text).then(
          () => context.announcer.say('Copied', 'polite'),
          (cause: unknown) => context.say(`Couldn't copy: ${message(cause)}`, true),
        );
      },
    });
    this.runStrip = new TabStrip({ label: 'Runs', onSelect: (id) => this.select({ kind: 'Run', group: id }, false) });
    this.shellStrip = new TabStrip({
      label: 'Shells',
      onSelect: (id) => this.select({ kind: 'Shell', terminal: Number(id) }, false),
      onClose: (id) => void this.closeShell(Number(id)),
      onRename: (id) => void this.renameShell(Number(id)),
    });
    const newShell = iconButton('plus', 'New shell', { keys: 'Ctrl Shift `', attributes: { id: 'new-shell' }, onClick: () => void this.newShell() });
    this.maxButton = iconButton('maximize', 'Maximize', { attributes: { id: 'panel-max', 'aria-pressed': 'false' }, onClick: () => this.maximize(this.app.getAttribute('data-panel') !== 'max') });
    const close = iconButton('close', 'Close panel', { attributes: { id: 'panel-close' }, onClick: () => this.close(true) });
    const bar = panelBar(
      [
        { name: 'Runs', tabs: this.runStrip.element },
        { name: 'Shells', tip: 'Your shells. Not sent to the agent.', tabs: this.shellStrip.element, tools: [newShell] },
      ],
      [this.maxButton, close],
    );
    this.element.replaceChildren(bar, this.problem, el('div', { class: 'fwa-term-panels' }, this.runPanel, this.shellPanel));
    this.element.addEventListener('keydown', (event) => {
      // Escape in the panel never stops the agent: it goes back to where the reader was.
      if (event.key === 'Escape' && !event.defaultPrevented) {
        event.stopPropagation();
        if (this.app.getAttribute('data-panel') === 'max') this.maximize(false);
      }
    });
    this.draw();
  }

  isOpen(): boolean {
    return this.app.getAttribute('data-panel') !== 'closed';
  }

  /** Runs not seen yet. */
  unseen(): number {
    return this.groups.reduce((sum, group) => sum + group.runs.filter((run) => !this.seen.has(run.key)).length, 0);
  }

  /** The runs that run now, the newest first: the status bar's "N running" opens the first. */
  running(): readonly TerminalRun[] {
    return this.groups.flatMap((group) => group.runs.filter((run) => run.end.kind === 'Running'));
  }

  /** Reads the reader's shells the first time the page opens. */
  start(): void {
    if (this.started) return;
    this.started = true;
    void this.refresh();
  }

  /** Another agent: its runs, none seen yet until the first catch-up. */
  reset(): void {
    this.groups = [];
    this.seen.clear();
    this.pinned.clear();
    this.caughtUp = false;
    this.highlight = undefined;
    if (this.shown?.kind === 'Run') this.shown = undefined;
    this.draw();
    this.hooks.changed();
  }

  /** The open agent's runs, as its conversation folds. */
  updateRuns(view: ConversationView, live: boolean): void {
    this.agent = view.conversation;
    this.groups = groupRuns(terminalRuns(view));
    // What ran before the page caught up is history, not news.
    if (live && !this.caughtUp) {
      this.caughtUp = true;
      for (const group of this.groups) for (const run of group.runs) this.seen.add(run.key);
    }
    if (this.isOpen() && this.shown?.kind === 'Run') this.markSeen(this.shown.group);
    this.draw();
    this.hooks.changed();
  }

  /** ↗ from a tool line: the panel opens on the call's run, marked, with the focus on its tab. */
  openRun(key: string): void {
    const group = this.groups.find((one) => one.runs.some((run) => run.key === key));
    if (group === undefined) return;
    this.highlight = key;
    this.open();
    this.select({ kind: 'Run', group: group.key }, true);
    this.runView.reveal();
  }

  /** The strip's Terminal button: open on the tab shown last, or close. */
  toggleFromStrip(): void {
    if (this.isOpen()) {
      this.close(false);
      return;
    }
    this.open();
    if (this.shown === undefined) {
      const first = this.groups[0];
      if (first !== undefined) this.shown = { kind: 'Run', group: first.key };
    }
    this.draw();
    this.focusShown();
  }

  /** Ctrl+`. */
  toggle(): void {
    if (!this.isOpen()) {
      this.returnTo = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
      this.open();
      const last = this.shown?.kind === 'Shell' ? this.shown.terminal : openTerminals(this.state).at(-1)?.terminal;
      if (last === undefined) void this.newShell();
      else this.select({ kind: 'Shell', terminal: last }, true);
      return;
    }
    if (!this.element.contains(document.activeElement)) {
      this.returnTo = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
      this.focusShown();
      return;
    }
    this.close(true);
  }

  close(returnFocus: boolean): void {
    const hadFocus = this.element.contains(document.activeElement);
    this.app.setAttribute('data-panel', 'closed');
    this.element.hidden = true;
    this.maxButton.setAttribute('aria-pressed', 'false');
    this.maxButton.querySelector('svg')?.replaceWith(icon('maximize'));
    this.hooks.changed();
    this.hooks.closed();
    if (!returnFocus && !hadFocus) return;
    const back = this.returnTo;
    this.returnTo = undefined;
    if (back !== undefined && back.isConnected && !this.element.contains(back)) back.focus();
    else this.hooks.back();
  }

  async newShell(): Promise<void> {
    if (!this.isOpen()) {
      this.returnTo ??= document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
      this.open();
    }
    await this.refresh();
    const cannot = this.failure ?? cannotOpen(this.state, client.MAX_OPEN_TERMINALS);
    if (cannot !== undefined) {
      this.say(cannot);
      this.draw();
      this.focusShown();
      return;
    }
    this.say('');
    try {
      const answer = await this.context.api.terminal({ kind: 'Open', name: newTerminalName(this.state) });
      if (answer.kind !== 'Opened') throw new Error(`the session answered with ${answer.kind}`);
      // Shown only once the shells are read with it: a read begun before the shell was opened would draw without it, and stop showing it.
      await this.refresh();
      this.select({ kind: 'Shell', terminal: answer.terminal }, true);
    } catch (cause) {
      this.say(`Couldn't open shell: ${message(cause)}`);
      void this.refresh();
    }
  }

  private open(): void {
    this.hooks.showing();
    if (this.isOpen()) return;
    this.app.setAttribute('data-panel', 'open');
    this.element.hidden = false;
    this.hooks.changed();
  }

  private maximize(max: boolean): void {
    this.app.setAttribute('data-panel', max ? 'max' : 'open');
    this.maxButton.setAttribute('aria-pressed', String(max));
    this.maxButton.querySelector('svg')?.replaceWith(icon(max ? 'restore' : 'maximize'));
  }

  private select(shown: Shown, focus: boolean): void {
    if (shown.kind === 'Run' && (this.shown?.kind !== 'Run' || this.shown.group !== shown.group) && !focus) this.highlight = undefined;
    this.shown = shown;
    if (shown.kind === 'Run') this.markSeen(shown.group);
    this.draw();
    if (focus) this.focusShown();
    this.hooks.changed();
  }

  private markSeen(group: string): void {
    for (const run of this.groups.find((one) => one.key === group)?.runs ?? []) this.seen.add(run.key);
  }

  private focusShown(): void {
    this.hooks.showing();
    const shown = this.shown;
    if (shown?.kind === 'Shell') {
      const shell = this.shells.get(shown.terminal);
      if (shell !== undefined) {
        shell.view.prompt.focus();
        return;
      }
    }
    if (shown?.kind === 'Run') {
      this.runStrip.focus(shown.group);
      return;
    }
    (this.runStrip.current() ?? this.shellStrip.current() ?? need('#new-shell', HTMLElement)).focus();
  }

  private say(text: string): void {
    this.problem.textContent = text;
  }

  // --- drawing ---

  private orderedGroups(): readonly RunGroup[] {
    return [...this.groups.filter((group) => this.pinned.has(group.key)), ...this.groups.filter((group) => !this.pinned.has(group.key))];
  }

  private draw(): void {
    const groups = this.orderedGroups();
    if (this.shown?.kind === 'Run' && !groups.some((group) => group.key === (this.shown?.kind === 'Run' ? this.shown.group : ''))) this.shown = undefined;
    const runTabs = groups.map((group): StripTab => {
      const last = group.runs[group.runs.length - 1];
      const tone = last === undefined ? 'ok' : endTone(last.end);
      const fresh = group.runs.some((run) => !this.seen.has(run.key));
      const mark: StateKind | 'new' = tone !== 'run' && fresh ? 'new' : TONE_STATES[tone];
      const state = last === undefined ? '' : describeRunEnd(last.end, last.output);
      return { id: group.key, label: group.label, tabId: `run-tab-${slug(group.key)}`, panelId: 'run-panel', mono: true, mark, pinned: this.pinned.has(group.key), description: fresh ? `${state}, new run` : state, tip: group.command };
    });
    const open = openTerminals(this.state);
    const shellTabs = open.map((terminal): StripTab => ({
      id: String(terminal.terminal),
      label: terminal.name,
      tabId: `shell-tab-${terminal.terminal}`,
      panelId: 'shell-panel',
      icon: 'terminal',
      closable: true,
      ...(runningRun(terminal) === undefined ? {} : { mark: 'run' as const, description: 'Running' }),
    }));
    if (this.shown?.kind === 'Shell' && !open.some((terminal) => this.shown?.kind === 'Shell' && terminal.terminal === this.shown.terminal)) this.shown = undefined;
    const shown = this.shown;
    this.runStrip.update(runTabs, shown?.kind === 'Run' ? shown.group : undefined);
    this.shellStrip.update(shellTabs, shown?.kind === 'Shell' ? String(shown.terminal) : undefined);

    // The run panel.
    const group = shown?.kind === 'Run' ? this.groups.find((one) => one.key === shown.group) : undefined;
    this.runPanel.hidden = shown?.kind === 'Shell';
    if (group === undefined) {
      this.runPanel.removeAttribute('aria-labelledby');
      this.runPanel.replaceChildren(el('p', { class: 'panel-empty' }, this.groups.length === 0 ? 'No runs yet' : 'Choose a run'));
    } else {
      this.runPanel.setAttribute('aria-labelledby', `run-tab-${slug(group.key)}`);
      const runs: RunEntry[] = group.runs.map((run, index) => {
        const { out, err } = splitRunOutput(run.output);
        return { key: run.key, head: `#${index + 1}`, end: { text: describeRunEnd(run.end, run.output), tone: endTone(run.end) }, prompt: prompt(run), output: out, errors: err };
      });
      this.runView.update({ command: group.command, agent: this.agent, runs, ...(this.highlight === undefined ? {} : { highlight: this.highlight }), pinned: this.pinned.has(group.key) });
      if (this.runView.element.parentElement !== this.runPanel) this.runPanel.replaceChildren(this.runView.element);
    }

    // The shell panel.
    this.shellPanel.hidden = shown?.kind !== 'Shell';
    if (shown?.kind === 'Shell') {
      const terminal = open.find((one) => one.terminal === shown.terminal);
      const shell = terminal === undefined ? undefined : this.shellOf(terminal);
      this.shellPanel.setAttribute('aria-labelledby', `shell-tab-${shown.terminal}`);
      if (shell !== undefined && shell.view.element.parentElement !== this.shellPanel) this.shellPanel.replaceChildren(shell.view.element);
    }
    for (const terminal of open) this.drawShell(terminal);
  }

  // --- the reader's shells ---

  private shellOf(terminal: UserTerminal): Shell {
    const had = this.shells.get(terminal.terminal);
    if (had !== undefined) return had;
    const number = terminal.terminal;
    const view = new ShellView({
      label: `Command: ${terminal.name}`,
      name: terminal.name,
      onRun: (line) => this.enter(number, line),
      onStop: () => void this.stopShell(number),
      onHistory: (key, line) => this.history(number, key, line),
    });
    const made: Shell = { view, place: { at: Number.MAX_SAFE_INTEGER, draft: '' }, queue: [], starting: false, stopping: false };
    this.shells.set(number, made);
    return made;
  }

  private drawShell(terminal: UserTerminal): void {
    const shell = this.shellOf(terminal);
    shell.view.update(shellRows(terminal, shell.queue, this.context.info.main));
    shell.view.rename(terminal.name);
    shell.view.prompt.setPrompt(userPrompt(terminal.cwd, this.context.info.main));
    const running = runningRun(terminal) !== undefined || shell.starting;
    if (!running) shell.stopping = false;
    shell.view.prompt.setRunning(running, !running ? '' : shell.stopping ? 'Stopping…' : 'Running · Ctrl+C stops');
  }

  private terminal(number: number): UserTerminal | undefined {
    return this.state.terminals.find((terminal) => terminal.terminal === number);
  }

  private enter(number: number, line: string): void {
    const terminal = this.terminal(number);
    const shell = this.shells.get(number);
    if (terminal === undefined || shell === undefined) return;
    const step = enterLine(terminal, shell.queue, line, shell.starting);
    shell.queue = step.queue;
    shell.place = { at: Number.MAX_SAFE_INTEGER, draft: '' };
    shell.view.prompt.input.value = '';
    if (step.kind === 'Run') void this.run(number, step.command);
    this.drawShell(terminal);
  }

  /** Runs the first line that waits, if the shell is free. */
  private pump(number: number): void {
    const terminal = this.terminal(number);
    const shell = this.shells.get(number);
    if (terminal === undefined || shell === undefined) return;
    const step = nextLine(terminal, shell.queue, shell.starting);
    shell.queue = step.queue;
    if (step.kind === 'Run') void this.run(number, step.command);
  }

  private async run(number: number, command: string): Promise<void> {
    const shell = this.shells.get(number);
    if (shell === undefined) return;
    shell.starting = true;
    try {
      const answer = await this.context.api.terminal({ kind: 'Run', terminal: number, command });
      if (answer.kind !== 'Started') throw new Error(`the session answered with ${answer.kind}`);
      this.toAnnounce.add(`${number}.${answer.run}`);
      this.say('');
    } catch (cause) {
      this.say(`Didn't run: ${message(cause)}`);
    } finally {
      shell.starting = false;
    }
    await this.refresh();
  }

  private async stopShell(number: number): Promise<void> {
    const shell = this.shells.get(number);
    try {
      await this.context.api.terminal({ kind: 'Stop', terminal: number });
      if (shell !== undefined) {
        shell.stopping = true;
        shell.view.prompt.setRunning(true, 'Stopping…');
      }
    } catch (cause) {
      this.say(`Couldn't stop: ${message(cause)}`);
      void this.refresh();
    }
  }

  private history(number: number, key: 'Up' | 'Down', line: string): string {
    const terminal = this.terminal(number);
    const shell = this.shells.get(number);
    if (terminal === undefined || shell === undefined) return line;
    const stepped = stepHistory(commandHistory(terminal), shell.place, line, key);
    shell.place = stepped.place;
    return stepped.text;
  }

  private async renameShell(number: number): Promise<void> {
    const terminal = this.terminal(number);
    if (terminal === undefined) return;
    const input = el('input', { class: 'fwa-input', type: 'text', value: terminal.name, maxlength: String(client.MAX_TERMINAL_NAME), 'aria-label': 'Name', autocomplete: 'off', spellcheck: 'false' });
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        input.closest('dialog')?.querySelector<HTMLButtonElement>('[data-value="rename"]')?.click();
      }
    });
    const chosen = await openDialog({ title: 'Rename shell', body: [input], actions: [{ label: 'Cancel', value: 'cancel' }, { label: 'Rename', value: 'rename', variant: 'primary' }], field: input, until: this.context.lifetime });
    // The tab that opened the dialog may have been drawn again while it was open: the focus goes to the shell's tab as it is now.
    if (this.shellStrip.element.contains(document.activeElement) || document.activeElement === document.body) this.shellStrip.focus(String(number));
    const name = input.value.trim();
    if (chosen !== 'rename' || name === '' || name === terminal.name) return;
    try {
      await this.context.api.terminal({ kind: 'Rename', terminal: number, name });
      await this.refresh();
    } catch (cause) {
      this.say(`Couldn't rename: ${message(cause)}`);
    }
  }

  private async closeShell(number: number): Promise<void> {
    const open = openTerminals(this.state);
    const index = open.findIndex((terminal) => terminal.terminal === number);
    const hadFocus = this.element.contains(document.activeElement);
    try {
      await this.context.api.terminal({ kind: 'Close', terminal: number });
    } catch (cause) {
      this.say(`Couldn't close: ${message(cause)}`);
      return;
    }
    this.say('');
    this.shells.delete(number);
    if (this.shown?.kind === 'Shell' && this.shown.terminal === number) {
      const next = open[index + 1] ?? open[index - 1];
      this.shown = next === undefined ? undefined : { kind: 'Shell', terminal: next.terminal };
    }
    await this.refresh();
    if (hadFocus) {
      if (this.shown?.kind === 'Shell') this.shellStrip.focus(String(this.shown.terminal));
      else this.focusShown();
    }
  }

  private refresh(): Promise<void> {
    if (this.refreshing !== undefined) {
      this.again = true;
      return this.refreshing;
    }
    const reading = (async (): Promise<void> => {
      do {
        this.again = false;
        await this.read();
      } while (this.again);
    })();
    this.refreshing = reading.finally(() => {
      this.refreshing = undefined;
    });
    return this.refreshing;
  }

  private async read(): Promise<void> {
    let state = this.state;
    try {
      for (;;) {
        const answer = await this.context.api.terminal({ kind: 'Log', from: state.next, limit: client.MAX_TERMINAL_PAGE });
        if (answer.kind !== 'Log') throw new Error(`the session answered with ${answer.kind}`);
        state = readTerminals(state, answer);
        if (answer.events.length === 0 || state.next >= answer.end) break;
      }
    } catch (cause) {
      this.failure = `Couldn't read shells: ${message(cause)}`;
      this.say(this.failure);
      return;
    }
    if (this.failure !== undefined) this.say('');
    this.failure = undefined;
    this.state = state;
    this.draw();
    this.announceEnds();
    this.waitForRuns();
    for (const terminal of openTerminals(state)) this.pump(terminal.terminal);
  }

  private waitForRuns(): void {
    for (const terminal of this.state.terminals) {
      const run = runningRun(terminal);
      if (run === undefined) continue;
      const key = `${terminal.terminal}.${run.run}`;
      this.toAnnounce.add(key);
      if (this.waiting.has(key)) continue;
      this.waiting.add(key);
      this.context.api.terminal({ kind: 'Wait', terminal: terminal.terminal, run: run.run }).then(
        () => {
          this.waiting.delete(key);
          void this.refresh();
        },
        () => {
          this.waiting.delete(key);
          setTimeout(() => void this.refresh(), RETRY_MS);
        },
      );
    }
  }

  /** Says, politely and once, how each command seen running ended. Never its output. */
  private announceEnds(): void {
    for (const terminal of this.state.terminals) {
      for (const run of terminal.runs) {
        const key = `${terminal.terminal}.${run.run}`;
        if (run.end.kind === 'Ended' && this.toAnnounce.delete(key)) this.context.announcer.say(announceEnd(terminal, run), 'polite');
      }
    }
  }
}
