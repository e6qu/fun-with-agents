// The bodies of the terminal panel's tabs (DESIGN 32.5). A run view shows
// every run of one command an agent ran, stacked, read-only; a shell view is
// one of the reader's own shells, its history above and its prompt below.
// Both share the terminal's look: mono type, `$` prompts, exit codes.

import { el, uid, visuallyHidden } from '../dom/dom.ts';
import type { Child } from '../dom/dom.ts';
import { iconButton } from './button.ts';
import { TerminalPrompt } from './terminal-prompt.ts';
import { tooltip } from './tooltip.ts';
import type { TerminalPromptOptions } from './terminal-prompt.ts';

export type EndTone = 'ok' | 'fail' | 'warn' | 'run';

/** One run of a command. */
export interface RunEntry {
  /** Unique in the view: the tool call's key. */
  readonly key: string;
  /** "#1 12:04:31 4.2s". */
  readonly head: string;
  /** How it ended: "exit 0", "exit 1", "running", "denied". */
  readonly end: { readonly text: string; readonly tone: EndTone };
  /** The prompt and the command, as typed: "$ npm test". */
  readonly prompt: string;
  /** What it wrote, without the words that say how it ended (the header says that). */
  readonly output: string;
  /** What it wrote to its error stream, shown after the output with a red bar beside it. */
  readonly errors?: string;
}

export interface RunViewData {
  /** The command, as the header shows it. */
  readonly command: string;
  /** Who ran it: "main", "release-check › lint". */
  readonly agent: string;
  readonly runs: readonly RunEntry[];
  /** The run marked, by its key; by default the last. */
  readonly highlight?: string;
  readonly pinned: boolean;
}

export interface RunViewOptions {
  readonly onGoToCall: (key: string) => void;
  readonly onPin: () => void;
  /** "Copied" or a failure, said by the caller. */
  readonly onCopy: (text: string) => void;
}

/**
 * Every run of one command, stacked, under a header: the command, who ran
 * it, "Run i of n · exit" (only "exit" when there is one run, whose own line
 * then is said but not shown), and Go to call, Pin and Copy output. The output is
 * a log a keyboard can scroll; the run shown is marked with a bar and a tint.
 */
export class RunView {
  readonly element: HTMLElement;
  private readonly command: HTMLElement;
  private readonly agent: HTMLElement;
  private readonly which: HTMLElement;
  private readonly pin: HTMLButtonElement;
  private readonly log: HTMLElement;
  private data: RunViewData | undefined;

  constructor(options: RunViewOptions) {
    this.command = el('code', { class: 'fwa-run-command' });
    this.agent = el('span', { class: 'fwa-run-agent' });
    this.which = el('span', { class: 'fwa-run-which' });
    const goTo = iconButton('goto', 'Go to call', { onClick: () => options.onGoToCall(this.shown()?.key ?? '') });
    this.pin = iconButton('pin', 'Pin', { onClick: () => options.onPin(), attributes: { 'aria-pressed': 'false' } });
    const copy = iconButton('copy', 'Copy output', { onClick: () => options.onCopy(this.data?.runs.map((run) => [run.prompt, run.output, run.errors ?? ''].filter((part) => part !== '').join('\n')).join('\n') ?? '') });
    for (const made of [goTo, this.pin, copy]) made.classList.add('fwa-run-tool');
    this.log = el('div', { class: 'fwa-run-log', role: 'log', tabindex: '0', 'aria-label': 'Output' });
    this.element = el('div', { class: 'fwa-run-view' }, el('div', { class: 'fwa-run-head' }, this.command, this.agent, this.which, el('span', { class: 'fwa-run-gap' }), goTo, this.pin, copy), this.log);
  }

  update(data: RunViewData): void {
    const pinned = this.log.scrollHeight - this.log.scrollTop - this.log.clientHeight < 24;
    this.data = data;
    this.command.textContent = `$ ${data.command}`;
    this.agent.textContent = data.agent;
    this.pin.setAttribute('aria-pressed', String(data.pinned));
    this.log.setAttribute('aria-label', `Output: ${data.command}`);
    const marked = this.shown();
    this.log.replaceChildren(
      ...data.runs.map((run) => {
        const block = el(
          'div',
          { class: `fwa-run${run.key === marked?.key ? ' fwa-run--marked' : ''}`, 'data-run': run.key },
          // One run: the header says how it ended, so its own line is only said.
          el('div', { class: `fwa-run-line${data.runs.length === 1 ? ' fwa-visually-hidden' : ''}` }, `${run.head} `, el('span', { class: `fwa-run-end fwa-run-end--${run.end.tone}` }, run.end.text)),
          el(
            'pre',
            {},
            el('span', { class: 'fwa-run-prompt' }, run.prompt),
            ...(run.output === '' ? [] : ['\n', run.output]),
            ...(run.errors === undefined || run.errors === '' ? [] : [el('span', { class: 'fwa-run-err' }, visuallyHidden('stderr: '), run.errors)]),
          ),
        );
        return block;
      }),
    );
    const index = marked === undefined ? -1 : data.runs.indexOf(marked);
    this.which.replaceChildren(
      ...(marked === undefined ? [] : [data.runs.length === 1 ? '' : `Run ${index + 1} of ${data.runs.length} · `, el('span', { class: `fwa-run-end--${marked.end.tone}` }, marked.end.text)]),
    );
    if (data.highlight !== undefined) this.reveal();
    else if (pinned) this.log.scrollTop = this.log.scrollHeight;
  }

  /** Scrolls the marked run into view. */
  reveal(): void {
    const key = this.shown()?.key;
    const block = [...this.log.querySelectorAll<HTMLElement>('[data-run]')].find((one) => one.getAttribute('data-run') === key);
    block?.scrollIntoView({ block: 'nearest' });
  }

  private shown(): RunEntry | undefined {
    const runs = this.data?.runs ?? [];
    return runs.find((run) => run.key === this.data?.highlight) ?? runs[runs.length - 1];
  }
}

/** A line of a shell's history. */
export type ShellLine =
  | { readonly kind: 'command'; readonly prompt: string; readonly command: string }
  | { readonly kind: 'output'; readonly text: string }
  | { readonly kind: 'end'; readonly text: string; readonly tone: EndTone }
  | { readonly kind: 'queued'; readonly command: string }
  | { readonly kind: 'note'; readonly text: string };

/**
 * One of the reader's shells: its history as a log, and its prompt at the
 * bottom. The prompt names the tree it runs in: "main /workspace $".
 */
export class ShellView {
  readonly element: HTMLElement;
  readonly prompt: TerminalPrompt;
  private readonly log: HTMLElement;

  constructor(options: TerminalPromptOptions & { readonly name: string }) {
    const id = uid('fwa-shell');
    // Not read out line by line: the page says how each command ended.
    this.log = el('div', { id, class: 'fwa-shell-log', role: 'log', 'aria-live': 'off', tabindex: '0', 'aria-label': `Output: ${options.name}` });
    this.prompt = new TerminalPrompt(options);
    this.element = el('div', { class: 'fwa-shell-view' }, this.log, this.prompt.element);
  }

  update(lines: readonly ShellLine[]): void {
    const pinned = this.log.scrollHeight - this.log.scrollTop - this.log.clientHeight < 24;
    this.log.replaceChildren(...lines.map((line) => el('pre', { class: `fwa-shell-line fwa-shell-line--${line.kind}` }, ...shellLine(line))));
    if (pinned) this.log.scrollTop = this.log.scrollHeight;
  }

  rename(name: string): void {
    this.log.setAttribute('aria-label', `Output: ${name}`);
  }
}

function shellLine(line: ShellLine): Child[] {
  switch (line.kind) {
    case 'command':
      return [el('span', { class: 'fwa-run-prompt' }, `${line.prompt} `), line.command];
    case 'output':
      return [line.text];
    case 'end':
      return [el('span', { class: `fwa-run-end fwa-run-end--${line.tone}` }, line.text)];
    case 'queued':
      return [el('span', { class: 'fwa-run-end fwa-run-end--run' }, `queued: ${line.command}`)];
    case 'note':
      return [el('span', { class: 'fwa-run-end' }, line.text)];
  }
}

/** A named group of tabs in the panel's bar: "Runs" or "Shells", with its tooltip and its own tools (New shell). */
export interface PanelGroup {
  readonly name: string;
  readonly tip?: string;
  readonly tabs: HTMLElement;
  readonly tools?: readonly HTMLElement[];
}

/**
 * The bar of the terminal panel: several tablists in one row, each after its
 * name, then the panel's tools (Maximize, Close). Arrows stay within a group;
 * Tab goes from group to group.
 */
export function panelBar(groups: readonly PanelGroup[], tools: readonly HTMLElement[]): HTMLElement {
  return el(
    'div',
    { class: 'fwa-panel-bar' },
    ...groups.map((group) => {
      const name = el('span', { class: 'fwa-panel-group-name' }, group.name);
      // The pointer on the name, or the keyboard on the group's tabs, shows the tip; a screen reader hears
      // it with the tabs, which it describes. The name is not a tab stop: Tab goes from group to group.
      if (group.tip !== undefined) {
        const tip = tooltip(name, group.tip, { role: 'description', focus: group.tabs });
        group.tabs.setAttribute('aria-describedby', tip.element.id);
      }
      return el('div', { class: 'fwa-panel-group' }, name, group.tabs, ...(group.tools ?? []));
    }),
    el('span', { class: 'fwa-panel-tools' }, ...tools),
  );
}
