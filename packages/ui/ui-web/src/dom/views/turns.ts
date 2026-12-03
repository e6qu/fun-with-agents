// The Turns view (design 32.3, with 30.4), loaded on first use: the main
// agent's turns, each with what it changed, its diff on request, and a rewind
// to its start. It reads and rewinds through the same session functions as
// `fwa turns` and `fwa rewind`; a rewind is asked about first, in a dialog.

import type { client } from '@fwa/codec';
import { button, dataTable, diffBlock, el, iconButton, keepFocus, openDialog, statusBadge, tableScroller } from '@fwa/design';
import type { Child } from '@fwa/design';
import { parseUnified } from '../../pure/unified.ts';
import { formatBytes } from '../../pure/format.ts';
import type { LazyView, ViewContext } from './context.ts';
import { message } from './context.ts';

function snapshot(summary: client.TurnSummary['snapshot']): string {
  switch (summary.kind) {
    case 'None':
      return 'none taken';
    case 'Held':
      return `held, ${formatBytes(summary.bytes)}`;
    case 'Compacted':
      return 'merged by retention';
    case 'Merged':
      return 'merged by the layer depth limit';
    case 'Gone':
      return 'dropped by a rewind';
  }
}

function changes(turn: client.TurnSummary): string {
  if (turn.changes.kind === 'NotKnown') return turn.changes.reason;
  if (turn.changes.files.length === 0) return 'no files';
  const shown = turn.changes.files.slice(0, 4).map((file) => `${file.change.toLowerCase()} ${file.path}`);
  return `${shown.join(', ')}${turn.changes.files.length > 4 ? `, and ${turn.changes.files.length - 4} more` : ''}`;
}

export class TurnsView implements LazyView {
  private readonly context: ViewContext;
  private readonly list = el('div', { class: 'turns-list' });
  private readonly diff = el('div', { class: 'turns-diff', 'aria-live': 'off' });
  private turns: client.TurnList | undefined;
  private problem = '';
  private reading = false;
  private readAt = -1;

  constructor(context: ViewContext, pane: HTMLElement) {
    this.context = context;
    const refresh = iconButton('refresh', 'Read the turns again', { variant: 'secondary', attributes: { 'data-key': 'turns-refresh' }, onClick: () => void this.read() });
    pane.replaceChildren(
      el('p', { class: 'view-note' }, "The main agent's turns. A rewind goes back to the start of a turn: the conversation and the workspace return to how they were, and the turns after it are marked undone."),
      el('div', { class: 'view-tools' }, refresh),
      this.list,
      this.diff,
    );
  }

  show(): void {
    void this.read();
  }

  update(): void {
    if (this.context.view().conversation !== this.context.info.main) return;
    if (!this.reading && this.readAt !== this.context.view().next && this.context.view().activity === 'Stopped') void this.read();
  }

  private async read(): Promise<void> {
    if (this.reading) return;
    this.reading = true;
    const at = this.context.view().next;
    try {
      this.turns = await this.context.api.turns();
      this.problem = '';
      this.readAt = at;
    } catch (cause) {
      this.problem = `The turns cannot be read: ${message(cause)}`;
    } finally {
      this.reading = false;
    }
    this.draw();
  }

  private draw(): void {
    keepFocus(this.list, () => {
      if (this.problem !== '') {
        this.list.replaceChildren(el('p', { class: 'details-note view-problem' }, this.problem));
        return;
      }
      const turns = this.turns?.turns ?? [];
      if (turns.length === 0) {
        this.list.replaceChildren(el('p', { class: 'details-note' }, this.turns === undefined ? 'Reading…' : 'No turns yet.'));
        return;
      }
      this.list.replaceChildren(
        tableScroller(dataTable(
          'Turns of the main agent',
          [
            { key: 'turn', label: 'Turn', numeric: true },
            { key: 'opening', label: 'Opened by' },
            // Whether a rewind undid it, not how it ended: a turn that failed is kept until a rewind goes back past it.
            { key: 'state', label: 'Kept or undone' },
            { key: 'changes', label: 'Changed' },
            { key: 'snapshot', label: 'Snapshot' },
            { key: 'actions', label: 'Actions' },
          ],
          turns.map((turn) => {
            const actions: Child[] = [button('Show diff', { attributes: { 'data-key': `turn-diff:${turn.turn}`, 'aria-label': `Show diff of turn ${turn.turn}` }, onClick: () => void this.showDiff(turn.turn) })];
            // Quiet: the dialog it opens is where the danger is said and confirmed.
            if (turn.state === 'Kept' && turn.rewindable) actions.push(' ', button('Rewind to this turn…', { variant: 'quiet', attributes: { 'data-key': `turn-rewind:${turn.turn}`, 'aria-label': `Rewind to this turn… (turn ${turn.turn})` }, onClick: () => void this.rewind(turn) }));
            return {
              key: String(turn.turn),
              cells: [
                String(turn.turn),
                turn.opening.length > 120 ? `${turn.opening.slice(0, 119)}…` : turn.opening,
                statusBadge(turn.state === 'Kept' ? 'kept' : 'undone', 'neutral'),
                `${changes(turn)}${turn.through > turn.turn ? ` (through turn ${turn.through})` : ''}`,
                snapshot(turn.snapshot),
                el('span', { class: 'turn-actions' }, ...actions),
              ],
            };
          }),
        ), 'Turns of the main agent'),
      );
    });
  }

  private async showDiff(turn: number): Promise<void> {
    try {
      const diff = await this.context.api.turnDiff(turn);
      const files = parseUnified(diff.diff);
      const heading = el('h3', { id: 'turns-diff-heading', tabindex: '-1' }, `Diff of turn ${turn}`);
      this.diff.replaceChildren(
        el(
          'section',
          { 'aria-labelledby': 'turns-diff-heading' },
          heading,
          files.length === 0 ? el('p', {}, 'Nothing changed.') : '',
          ...files.map((file) => (file.note === '' ? diffBlock(file.path, file.lines) : el('p', {}, `${file.path}: ${file.note}`))),
          diff.complete ? '' : el('p', {}, 'The diff is cut short.'),
        ),
      );
      heading.focus();
    } catch (cause) {
      this.context.say(`The diff of turn ${turn} cannot be read: ${message(cause)}`, true);
    }
  }

  private async rewind(turn: client.TurnSummary): Promise<void> {
    const later = (this.turns?.turns ?? []).filter((other) => other.turn > turn.turn && other.state === 'Kept').length;
    const chosen = await openDialog({
      title: `Rewind to turn ${turn.turn}?`,
      body: [
        el('p', {}, `The conversation and the workspace go back to how they were when turn ${turn.turn} started. ${later === 0 ? 'This turn is undone.' : `This turn and the ${later} after it are undone.`}`),
        el('p', {}, 'The undone turns stay in the log, marked undone.'),
      ],
      actions: [
        { label: 'Keep the turns', value: 'keep' },
        { label: 'Rewind', value: 'rewind', variant: 'danger' },
      ],
      initial: 'keep',
    });
    if (chosen !== 'rewind') return;
    try {
      await this.context.api.rewind(turn.turn);
      this.context.announcer.say(`Rewound to the start of turn ${turn.turn}.`, 'polite');
      this.diff.replaceChildren();
      await this.read();
    } catch (cause) {
      this.context.say(`The rewind to turn ${turn.turn} did not happen: ${message(cause)}`, true);
    }
  }
}
