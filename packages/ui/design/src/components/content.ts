// What a conversation shows: code, diffs and the terminal. Each uses the
// tokens, so they follow the theme (the terminal is dark in both).

import { el, scrollable, visuallyHidden } from '../dom/dom.ts';

/** A block of code or program output. It is a named, focusable region while it scrolls. */
export function codeBlock(text: string, label: string, options: { readonly language?: string } = {}): HTMLPreElement {
  const pre = el('pre', { class: 'fwa-code' }, el('code', options.language === undefined ? {} : { 'data-language': options.language }, text));
  scrollable(pre, label);
  return pre;
}

export interface DiffLine {
  readonly kind: 'Added' | 'Removed' | 'Same';
  readonly text: string;
}

/**
 * The lines a change added and removed. The mark (+ or −) is drawn for the
 * eye; a screen reader is told "added" or "removed" in words.
 */
export function diffBlock(path: string, lines: readonly DiffLine[]): HTMLElement {
  const box = el('div', { class: 'fwa-diff', role: 'figure', 'aria-label': `Changes to ${path}` });
  for (const line of lines) {
    const mark = line.kind === 'Added' ? '+' : line.kind === 'Removed' ? '−' : ' ';
    const said = line.kind === 'Added' ? 'added: ' : line.kind === 'Removed' ? 'removed: ' : '';
    box.append(el('div', { class: `fwa-diff-line fwa-diff-${line.kind}` }, el('span', { class: 'fwa-diff-mark', 'aria-hidden': 'true' }, mark), said === '' ? '' : visuallyHidden(said), el('span', { class: 'fwa-diff-text' }, line.text)));
  }
  scrollable(box, `Changes to ${path}`);
  return box;
}

// --- the terminal ------------------------------------------------------------------------------------------

export interface TerminalRun {
  /** Stays the same for the same run, so that a redraw changes only what changed. */
  readonly key: string;
  readonly prompt: string;
  readonly source: string;
  /** A note after the source, such as where the run came from. */
  readonly note?: string;
  readonly output: string;
  readonly end: string;
  readonly tone: 'success' | 'danger' | 'warning' | 'neutral';
  /** Further classes on the run's element. */
  readonly className?: string;
}

export interface TerminalClasses {
  readonly run?: string;
  readonly source?: string;
  readonly output?: string;
  readonly end?: string;
}

export interface TerminalOptions {
  /** False when the log is not to be read out as it changes. A log is polite by default. */
  readonly live?: boolean;
}

/**
 * The terminal surface: program runs, in order, as a log (`role="log"`). A
 * redraw adds the runs that are new and replaces those that changed, and
 * leaves the rest, so that a screen reader is told only what is new.
 */
export class TerminalSurface {
  readonly element: HTMLElement;
  private readonly classes: TerminalClasses;
  private shown: TerminalRun[] = [];

  /**
   * `live: false` keeps the log out of the page's live regions
   * (`aria-live="off"`): for output the reader asked for, which the page
   * sums up itself, so that a long output is not read out line by line.
   */
  constructor(label: string, classes: TerminalClasses = {}, element?: HTMLElement, options: TerminalOptions = {}) {
    this.classes = classes;
    this.element = element ?? el('div');
    this.element.classList.add('fwa-terminal');
    this.element.setAttribute('role', 'log');
    this.element.setAttribute('aria-label', label);
    if (options.live === false) this.element.setAttribute('aria-live', 'off');
  }

  /** Names the log again, as when what it shows is renamed. */
  relabel(label: string): void {
    this.element.setAttribute('aria-label', label);
  }

  update(runs: readonly TerminalRun[], empty: string): void {
    if (runs.length === 0) {
      this.shown = [];
      this.element.replaceChildren(el('p', { class: 'fwa-terminal-empty' }, empty));
      return;
    }
    if (this.shown.length === 0) this.element.replaceChildren();
    const keep = new Set(runs.map((run) => run.key));
    for (const child of [...this.element.children]) {
      const key = child.getAttribute('data-key');
      if (key === null || !keep.has(key)) child.remove();
    }
    const before = new Map(this.shown.map((run) => [run.key, run]));
    let previous: Element | null = null;
    for (const run of runs) {
      const existing = [...this.element.children].find((child) => child.getAttribute('data-key') === run.key);
      const old = before.get(run.key);
      let node: Element;
      if (existing !== undefined && old !== undefined && same(old, run)) {
        node = existing;
      } else {
        node = this.draw(run);
        if (existing !== undefined) existing.replaceWith(node);
      }
      if (node.previousElementSibling !== previous || !node.isConnected) {
        if (previous === null) this.element.prepend(node);
        else previous.after(node);
      }
      previous = node;
    }
    this.shown = [...runs];
  }

  private draw(run: TerminalRun): HTMLElement {
    const c = this.classes;
    return el(
      'div',
      { class: `fwa-terminal-run ${c.run ?? ''} ${run.className ?? ''}`.trim(), 'data-key': run.key },
      el('pre', { class: `fwa-terminal-source ${c.source ?? ''}`.trim() }, el('span', { class: 'fwa-terminal-prompt', 'aria-hidden': 'true' }, run.prompt), run.source, run.note === undefined ? '' : el('span', { class: 'fwa-terminal-note' }, `  ${run.note}`)),
      run.output === '' ? '' : el('pre', { class: `fwa-terminal-output ${c.output ?? ''}`.trim() }, run.output),
      el('div', { class: `fwa-terminal-end fwa-terminal-end--${run.tone} ${c.end ?? ''}`.trim() }, run.end),
    );
  }
}

function same(a: TerminalRun, b: TerminalRun): boolean {
  return a.prompt === b.prompt && a.source === b.source && a.note === b.note && a.output === b.output && a.end === b.end && a.tone === b.tone && a.className === b.className;
}
