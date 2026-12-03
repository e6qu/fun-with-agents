// The user's terminals in the Terminal view (design 32.5, D58), loaded the
// first time the view opens. The view becomes a set of tabs: "Agent runs",
// the programs the open conversation's agent ran, always first; then one tab
// per terminal the user opened. Each terminal runs commands in the session's
// sandbox shell, one line at a time, in the main agent's working tree.
//
// Everything shown is the terminals' log, read from the session: a reload,
// or another page, shows the same terminals with the same history. A
// command's output comes when it ends, and is not read out as it comes: the
// page says in one short sentence how it ended.

import { client } from '@fwa/codec';
import { Tabs, TerminalPrompt, TerminalSurface, button, el, scrollable } from '@fwa/design';
import type { Announcer, TerminalRun as DrawnRun } from '@fwa/design';
import {
  EMPTY_TERMINALS,
  announceEnd,
  cannotOpen,
  commandHistory,
  describeUserRun,
  newTerminalName,
  openTerminals,
  readTerminals,
  runningRun,
  stepHistory,
  userPrompt,
  userRunOutput,
} from '../../pure/terminals.ts';
import type { HistoryPlace, TerminalsState, UserTerminal } from '../../pure/terminals.ts';
import type { ClientApi } from '../api.ts';
import { message } from './context.ts';

const RUNS_TAB = 'terminal-tab-runs';
const RUNS_PANEL = 'terminal-runs';
/** How long the view waits before it reads the log again after it lost the connection while a command ran. */
const RETRY_MS = 2000;

const ABOUT =
  'Commands run one line at a time in the session’s sandbox shell, in the main agent’s working tree, under the agent’s limits and with no network. ' +
  'There is no terminal device: programs that need one, such as editors, pagers and password prompts, are not supported. ' +
  'What you run here is recorded as yours and is not sent to the model; files you change are the agent’s files too.';

interface Panel {
  readonly terminal: number;
  readonly element: HTMLElement;
  readonly tabId: string;
  readonly surface: TerminalSurface;
  readonly prompt: TerminalPrompt;
  readonly renameButton: HTMLButtonElement;
  readonly renameForm: HTMLFormElement;
  readonly renameInput: HTMLInputElement;
  place: HistoryPlace;
}

export class UserTerminals {
  private readonly api: ClientApi;
  private readonly announcer: Announcer;
  private readonly pane: HTMLElement;
  private readonly runsPanel: HTMLElement;
  private readonly newButton: HTMLButtonElement;
  private readonly why: HTMLElement;
  private readonly problem: HTMLElement;
  private tablist: HTMLElement;
  private tabs: Tabs | undefined;
  private readonly panels = new Map<number, Panel>();
  private state: TerminalsState = EMPTY_TERMINALS;
  /** Why the log cannot be read, while it cannot. */
  private failure: string | undefined;
  private selected: number | 'Runs' = 'Runs';
  /** The tab names last drawn, so that the tabs are built again only when they change. */
  private drawnTabs = '';
  private refreshing: Promise<void> | undefined;
  private again = false;
  /** Runs being waited for, as `terminal.run`. */
  private readonly waiting = new Set<string>();
  /** Runs this page saw running, whose end it says when it comes. */
  private readonly toAnnounce = new Set<string>();

  /** Builds the terminals' tabs in `pane`, the Terminal view, around what it holds: the agent's runs. */
  constructor(api: ClientApi, announcer: Announcer, pane: HTMLElement) {
    this.api = api;
    this.announcer = announcer;
    this.pane = pane;
    this.runsPanel = el('div', { id: RUNS_PANEL, class: 'fwa-terminal-runs', tabindex: '0' }, ...pane.childNodes);
    this.why = el('p', { id: 'terminal-new-why', class: 'fwa-terminal-why' });
    this.newButton = button('New terminal', { attributes: { id: 'terminal-new', 'aria-describedby': 'terminal-new-why' }, onClick: () => void this.open() });
    this.tablist = el('div');
    this.problem = el('p', { class: 'fwa-terminal-problem', role: 'alert' });
    pane.replaceChildren(el('div', { class: 'fwa-terminal-bar' }, this.tablist, this.newButton, this.why), this.problem, this.runsPanel);
    this.render();
  }

  /** The view is shown: the log is read again, since another page may have changed it. */
  show(): void {
    void this.refresh();
  }

  // --- reading the log ---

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
        const answer = await this.api.terminal({ kind: 'Log', from: state.next, limit: client.MAX_TERMINAL_PAGE });
        if (answer.kind !== 'Log') throw new Error(`the session answered a log request with ${answer.kind}`);
        state = readTerminals(state, answer);
        if (answer.events.length === 0 || state.next >= answer.end) break;
      }
    } catch (cause) {
      this.failure = `The terminals cannot be read: ${message(cause)}`;
      this.render();
      return;
    }
    if (this.failure !== undefined) this.say('');
    this.failure = undefined;
    this.state = state;
    this.render();
    this.announceEnds();
    this.waitForRuns();
  }

  /** Waits for each command that runs, and reads the log again when it ends. */
  private waitForRuns(): void {
    for (const terminal of this.state.terminals) {
      const run = runningRun(terminal);
      if (run === undefined) continue;
      const key = `${terminal.terminal}.${run.run}`;
      this.toAnnounce.add(key);
      if (this.waiting.has(key)) continue;
      this.waiting.add(key);
      this.api.terminal({ kind: 'Wait', terminal: terminal.terminal, run: run.run }).then(
        () => {
          this.waiting.delete(key);
          void this.refresh();
        },
        (cause: unknown) => {
          this.waiting.delete(key);
          this.say(`Lost track of the command in ${terminal.name}: ${message(cause)}. Reading the terminals again.`);
          setTimeout(() => void this.refresh(), RETRY_MS);
        },
      );
    }
  }

  /** Says, politely and once, how each command this page saw running ended. Never its output. */
  private announceEnds(): void {
    for (const terminal of this.state.terminals) {
      for (const run of terminal.runs) {
        const key = `${terminal.terminal}.${run.run}`;
        if (run.end.kind === 'Ended' && this.toAnnounce.delete(key)) this.announcer.say(announceEnd(terminal, run), 'polite');
      }
    }
  }

  // --- drawing ---

  private render(): void {
    const open = openTerminals(this.state);
    if (this.selected !== 'Runs' && !open.some((terminal) => terminal.terminal === this.selected)) this.selected = 'Runs';
    for (const [number, panel] of this.panels) {
      if (open.some((terminal) => terminal.terminal === number)) continue;
      panel.element.remove();
      this.panels.delete(number);
    }
    for (const terminal of open) this.drawPanel(terminal);
    this.drawTabs(open);
    const cannot = this.failure ?? cannotOpen(this.state, client.MAX_OPEN_TERMINALS);
    if (cannot === undefined) this.newButton.removeAttribute('aria-disabled');
    else this.newButton.setAttribute('aria-disabled', 'true');
    this.why.textContent = cannot ?? '';
    if (this.failure !== undefined) this.say(this.failure);
  }

  private drawTabs(open: readonly UserTerminal[]): void {
    const selectedId = this.selected === 'Runs' ? RUNS_TAB : this.panelOf(this.selected).tabId;
    const drawn = open.map((terminal) => `${terminal.terminal}\u0000${terminal.name}`).join('\u0000\u0000');
    if (this.tabs !== undefined && drawn === this.drawnTabs) {
      this.tabs.select(selectedId);
      return;
    }
    this.drawnTabs = drawn;
    const focused = document.activeElement instanceof HTMLElement && this.tablist.contains(document.activeElement) ? document.activeElement.id : undefined;
    const tab = (id: string, panel: string, label: string): HTMLElement =>
      el('button', { type: 'button', role: 'tab', id, class: 'fwa-tab', 'aria-controls': panel, 'aria-selected': String(id === selectedId), tabindex: id === selectedId ? '0' : '-1' }, label);
    const tablist = el(
      'div',
      { role: 'tablist', 'aria-label': 'Terminals', class: 'fwa-tablist fwa-terminal-tabs' },
      tab(RUNS_TAB, RUNS_PANEL, 'Agent runs'),
      ...open.map((terminal) => tab(this.panelOf(terminal.terminal).tabId, this.panelOf(terminal.terminal).element.id, terminal.name)),
    );
    this.tablist.replaceWith(tablist);
    this.tablist = tablist;
    this.tabs = new Tabs(tablist, { onSelect: (id) => this.choose(id) });
    this.tabs.select(selectedId);
    if (focused !== undefined) (document.getElementById(focused) ?? document.getElementById(selectedId))?.focus();
  }

  private panelOf(terminal: number): Panel {
    const panel = this.panels.get(terminal);
    if (panel === undefined) throw new Error(`terminal ${terminal} has no panel`);
    return panel;
  }

  private drawPanel(terminal: UserTerminal): void {
    const panel = this.panels.get(terminal.terminal) ?? this.makePanel(terminal.terminal);
    const nearEnd = panel.surface.element.scrollHeight - panel.surface.element.scrollTop - panel.surface.element.clientHeight < 160;
    const runs = terminal.runs.map((run): DrawnRun => {
      const said = describeUserRun(run.end);
      return { key: String(run.run), prompt: userPrompt(run.cwd), source: run.command, output: userRunOutput(run.end), end: said.text, tone: said.tone, className: `fwa-terminal-user-run--${run.end.kind}` };
    });
    panel.surface.update(runs, 'Nothing has run in this terminal yet.');
    panel.surface.relabel(`Output of ${terminal.name}`);
    if (nearEnd) panel.surface.element.scrollTop = panel.surface.element.scrollHeight;
    panel.prompt.setPrompt(userPrompt(terminal.cwd));
    const running = runningRun(terminal);
    panel.prompt.setRunning(running !== undefined, running === undefined ? '' : 'A command runs. Ctrl+C or Stop ends it.');
    panel.prompt.input.setAttribute('aria-label', `Command for ${terminal.name}`);
    panel.renameButton.setAttribute('aria-label', `Rename ${terminal.name}`);
  }

  private makePanel(terminal: number): Panel {
    const element = el('div', { id: `terminal-panel-${terminal}`, class: 'fwa-terminal-panel' });
    const aboutId = `terminal-about-${terminal}`;
    const surface = new TerminalSurface(`Output of terminal ${terminal}`, {}, undefined, { live: false });
    scrollable(surface.element, `Output of terminal ${terminal}`);
    const prompt = new TerminalPrompt({
      label: `Command for terminal ${terminal}`,
      describedBy: [aboutId],
      onRun: (line) => void this.run(terminal, line),
      onStop: () => void this.stop(terminal),
      onHistory: (key, line) => this.history(terminal, key, line),
    });
    const renameInput = el('input', { class: 'fwa-input', type: 'text', id: `terminal-name-${terminal}`, maxlength: String(client.MAX_TERMINAL_NAME), autocomplete: 'off', required: '' });
    const renameForm = el(
      'form',
      { class: 'fwa-terminal-rename', 'aria-label': 'Rename the terminal' },
      el('label', { for: renameInput.id, class: 'fwa-field-label' }, 'Name'),
      renameInput,
      button('Save', { type: 'submit', variant: 'primary' }),
      button('Cancel', { onClick: () => this.endRename(terminal) }),
    );
    renameForm.hidden = true;
    const renameButton = button('Rename', { onClick: () => this.startRename(terminal) });
    const close = button('Close terminal', { onClick: () => void this.close(terminal) });
    renameForm.addEventListener('submit', (event) => {
      event.preventDefault();
      void this.rename(terminal, renameInput.value);
    });
    renameInput.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        this.endRename(terminal);
      }
    });
    element.append(el('div', { class: 'fwa-terminal-tools' }, renameButton, close), renameForm, el('p', { id: aboutId, class: 'fwa-terminal-about' }, ABOUT), surface.element, prompt.element);
    this.pane.append(element);
    const panel: Panel = { terminal, element, tabId: `terminal-tab-${terminal}`, surface, prompt, renameButton, renameForm, renameInput, place: { at: Number.MAX_SAFE_INTEGER, draft: '' } };
    this.panels.set(terminal, panel);
    return panel;
  }

  private say(text: string): void {
    this.problem.textContent = text;
  }

  // --- what the user does ---

  private choose(id: string): void {
    if (id === RUNS_TAB) this.selected = 'Runs';
    else for (const panel of this.panels.values()) if (panel.tabId === id) this.selected = panel.terminal;
    this.render();
  }

  private terminal(number: number): UserTerminal | undefined {
    return this.state.terminals.find((terminal) => terminal.terminal === number);
  }

  private async open(): Promise<void> {
    const cannot = this.failure ?? cannotOpen(this.state, client.MAX_OPEN_TERMINALS);
    if (cannot !== undefined) {
      this.say(cannot);
      return;
    }
    this.say('');
    try {
      const answer = await this.api.terminal({ kind: 'Open', name: newTerminalName(this.state) });
      if (answer.kind !== 'Opened') throw new Error(`the session answered with ${answer.kind}`);
      this.selected = answer.terminal;
      await this.refresh();
      this.panels.get(answer.terminal)?.prompt.focus();
    } catch (cause) {
      this.say(`No terminal was opened: ${message(cause)}`);
      void this.refresh();
    }
  }

  private async run(number: number, line: string): Promise<void> {
    const terminal = this.terminal(number);
    const panel = this.panels.get(number);
    if (terminal === undefined || panel === undefined) return;
    if (line.trim() === '') return;
    if (runningRun(terminal) !== undefined) {
      this.say(`A command runs in ${terminal.name}; Ctrl+C stops it.`);
      return;
    }
    this.say('');
    try {
      const answer = await this.api.terminal({ kind: 'Run', terminal: number, command: line });
      if (answer.kind !== 'Started') throw new Error(`the session answered with ${answer.kind}`);
      this.toAnnounce.add(`${number}.${answer.run}`);
      panel.prompt.input.value = '';
      panel.place = { at: Number.MAX_SAFE_INTEGER, draft: '' };
      await this.refresh();
    } catch (cause) {
      this.say(`The command did not run: ${message(cause)}`);
    }
  }

  private async stop(number: number): Promise<void> {
    const panel = this.panels.get(number);
    try {
      await this.api.terminal({ kind: 'Stop', terminal: number });
      panel?.prompt.setRunning(true, 'Stopping the command…');
    } catch (cause) {
      this.say(`The command was not stopped: ${message(cause)}`);
      void this.refresh();
    }
  }

  private history(number: number, key: 'Up' | 'Down', line: string): string {
    const terminal = this.terminal(number);
    const panel = this.panels.get(number);
    if (terminal === undefined || panel === undefined) return line;
    const stepped = stepHistory(commandHistory(terminal), panel.place, line, key);
    panel.place = stepped.place;
    return stepped.text;
  }

  private startRename(number: number): void {
    const panel = this.panels.get(number);
    const terminal = this.terminal(number);
    if (panel === undefined || terminal === undefined) return;
    panel.renameForm.hidden = false;
    panel.renameInput.value = terminal.name;
    panel.renameInput.focus();
    panel.renameInput.select();
  }

  private endRename(number: number): void {
    const panel = this.panels.get(number);
    if (panel === undefined) return;
    panel.renameForm.hidden = true;
    panel.renameButton.focus();
  }

  private async rename(number: number, name: string): Promise<void> {
    try {
      await this.api.terminal({ kind: 'Rename', terminal: number, name: name.trim() });
      this.say('');
      await this.refresh();
      this.endRename(number);
    } catch (cause) {
      this.say(`The terminal was not renamed: ${message(cause)}`);
    }
  }

  private async close(number: number): Promise<void> {
    const open = openTerminals(this.state);
    const index = open.findIndex((terminal) => terminal.terminal === number);
    try {
      await this.api.terminal({ kind: 'Close', terminal: number });
    } catch (cause) {
      this.say(`The terminal was not closed: ${message(cause)}`);
      return;
    }
    this.say('');
    if (this.selected === number) this.selected = open[index - 1]?.terminal ?? open[index + 1]?.terminal ?? 'Runs';
    await this.refresh();
    const selectedId = this.selected === 'Runs' ? RUNS_TAB : this.panels.get(this.selected)?.tabId;
    if (selectedId !== undefined) document.getElementById(selectedId)?.focus();
  }
}
