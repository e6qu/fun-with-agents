// The right side bar (DESIGN 32.3), Review: what the open agent changed
// against its base, main's turns with their diffs and rewinds, and the plan.

import type { client } from '@fwa/codec';
import { collapsibleSection, el, iconButton, keepFocus, openDialog, sideBar } from '@fwa/design';
import type { DiffLine } from '@fwa/design';
import { parseUnified, turnsChanges } from '../pure/unified.ts';
import type { UnifiedFile } from '../pure/unified.ts';
import { planRows } from '../pure/view.ts';
import type { ConversationView } from '../pure/view.ts';
import { planGraph, planList } from './chat.ts';
import { message, need } from './views/context.ts';
import type { ViewContext } from './views/context.ts';

export interface ReviewHooks {
  readonly openDiff: (path: string) => void;
  readonly turnDiff: (turn: number) => void;
  /** The changed paths, read afresh: the toggle's badge and the files' M marks. */
  readonly changed: (paths: readonly string[]) => void;
  /** The diffs the chat's tool calls hold, when the layer has no base to diff against. */
  readonly cardDiffs: () => readonly { readonly path: string; readonly lines: readonly DiffLine[] }[];
}

interface Change {
  readonly path: string;
  readonly added: number;
  readonly removed: number;
  readonly note: string;
}

function counted(path: string, lines: readonly DiffLine[], note: string): Change {
  let added = 0;
  let removed = 0;
  for (const line of lines) {
    if (line.kind === 'Added') added += 1;
    if (line.kind === 'Removed') removed += 1;
  }
  return { path, added, removed, note };
}

function stat(added: number, removed: number): HTMLElement {
  return el('span', { class: 'fwa-row-stat' }, el('span', { class: 'fwa-add' }, `+${added}`), ' ', el('span', { class: 'fwa-del' }, `−${removed}`));
}

/** Rewinds main to the start of a turn, once the reader says so. */
export async function confirmRewind(context: ViewContext, turn: number, last: number | undefined): Promise<boolean> {
  const body = last === undefined || last <= turn ? `Undoes turn ${turn}.` : `Undoes turns ${turn}–${last}.`;
  const chosen = await openDialog({ title: `Rewind to turn ${turn}?`, body: [el('p', {}, body)], until: context.lifetime, actions: [{ label: 'Cancel', value: 'cancel' }, { label: 'Rewind', value: 'rewind', variant: 'danger' }] });
  if (chosen !== 'rewind') return false;
  try {
    await context.api.rewind(turn);
    context.announcer.say(`Rewound to turn ${turn}`, 'polite');
    return true;
  } catch (cause) {
    context.say(`Couldn't rewind: ${message(cause)}`, true);
    return false;
  }
}

export class Review {
  private readonly context: ViewContext;
  private readonly hooks: ReviewHooks;
  private readonly changes = collapsibleSection({ title: 'Changes', level: 3, attributes: { id: 'review-changes' } });
  private readonly turns = collapsibleSection({ title: 'Turns', level: 3, attributes: { id: 'review-turns' } });
  private readonly plan = collapsibleSection({ title: 'Plan', level: 3, attributes: { id: 'review-plan' } });
  private generation = 0;
  private turnList: readonly client.TurnSummary[] = [];
  /** Main's changes, from its turns' diffs (`mainChanges`). */
  private turnFiles: readonly UnifiedFile[] = [];

  constructor(context: ViewContext, hooks: ReviewHooks) {
    this.context = context;
    this.hooks = hooks;
    need('#right', HTMLElement).replaceChildren(sideBar({ title: 'Review', body: [this.changes.element, this.turns.element, this.plan.element], attributes: { id: 'view-review' } }));
  }

  /** The newest turn, for a rewind's dialog. */
  lastTurn(): number | undefined {
    return this.turnList.reduce<number | undefined>((most, turn) => (turn.state === 'Kept' && (most === undefined || turn.turn > most) ? turn.turn : most), undefined);
  }

  /** Reads the changes, and main's turns, afresh. */
  refresh(): void {
    this.generation += 1;
    const generation = this.generation;
    const view = this.context.view();
    const conversation = view.conversation;
    const isMain = conversation === this.context.info.main;
    this.turns.element.hidden = !isMain;
    if (conversation === this.context.info.directory) {
      this.drawChanges([], 'No workspace');
      return;
    }
    // Main's turns are read once, for its Changes and its Turns.
    const turns = isMain ? this.context.api.turns() : undefined;
    if (!isMain) this.turnFiles = [];
    this.context.api
      .layer(conversation)
      .then(async (layer) => {
        if (generation !== this.generation) return;
        if (layer.kind === 'NoBase' && turns !== undefined) {
          await this.mainChanges(generation, turns);
          return;
        }
        const files = layer.kind === 'Diff' ? parseUnified(layer.diff).map((file) => counted(file.path, file.lines, file.note)) : [];
        // Mid-turn the layer may not hold the turn's writes yet: the chat's diffs stand in.
        if (layer.kind === 'Diff' && files.length > 0) {
          this.drawChanges(files, layer.complete ? '' : 'Truncated');
        } else {
          this.drawChanges(this.cardChanges(), '');
        }
      })
      .catch((cause: unknown) => {
        if (generation === this.generation) this.drawChanges([], `Couldn't read changes: ${message(cause)}`);
      });
    if (turns === undefined) return;
    turns.then(
      (list) => {
        if (generation !== this.generation) return;
        this.turnList = list.turns;
        this.drawTurns();
      },
      (cause: unknown) => {
        if (generation !== this.generation) return;
        this.turnList = [];
        this.turns.setMeta('');
        keepFocus(this.turns.body, () => this.turns.body.replaceChildren(el('p', { class: 'fwa-side-empty' }, `Couldn't read turns: ${message(cause)}`)));
      },
    );
  }

  /** Main's changed files and their lines, once Changes has read its turns: what a file's diff shows. */
  turnDiffs(): readonly UnifiedFile[] {
    return this.turnFiles;
  }

  /**
   * Main was forked from no layer, so its Changes are its kept turns' diffs, each
   * the turn's net change: a file written and then edited in one turn is one
   * change. Until a turn's diff holds anything, the chat's diffs stand in.
   */
  private async mainChanges(generation: number, turns: Promise<client.TurnList>): Promise<void> {
    const list = await turns;
    const changed = list.turns.filter((turn) => turn.state === 'Kept' && turn.changes.kind === 'Known' && turn.changes.files.length > 0);
    // A turn with no snapshot of its own is counted in with the one before it; any other turn whose changes are not known is said.
    const unknown = list.turns.flatMap((turn) => (turn.state === 'Kept' && turn.changes.kind === 'NotKnown' && turn.snapshot.kind !== 'None' ? [`Turn ${turn.turn}: ${turn.changes.reason}`] : []));
    const diffs = await Promise.all(changed.map((turn) => this.context.api.turnDiff(turn.turn)));
    if (generation !== this.generation) return;
    this.turnFiles = turnsChanges(diffs);
    const notes = [...unknown, ...(diffs.every((diff) => diff.complete) ? [] : ['Truncated'])].join(' · ');
    const files = this.turnFiles.map((file) => counted(file.path, file.lines, file.note));
    this.drawChanges(files.length > 0 || notes !== '' ? files : this.cardChanges(), notes);
  }

  private cardChanges(): readonly Change[] {
    return this.hooks.cardDiffs().map((diff) => counted(diff.path, diff.lines, ''));
  }

  /** The plan, as the conversation folds. */
  update(view: ConversationView): void {
    // A plan, once written, is the agent's plan; an agent without one may keep a list.
    if (view.plan !== undefined) {
      const rows = planRows(view.plan);
      const done = rows.filter((row) => row.standing === 'Done' || row.standing === 'Succeeded').length;
      this.plan.setMeta(`${done}/${rows.length}`);
      keepFocus(this.plan.body, () => this.plan.body.replaceChildren(planGraph(rows)));
      return;
    }
    const done = view.todo.filter((item) => item.status === 'Done').length;
    this.plan.setMeta(view.todo.length === 0 ? '' : `${done}/${view.todo.length}`);
    keepFocus(this.plan.body, () => this.plan.body.replaceChildren(view.todo.length === 0 ? el('p', { class: 'fwa-side-empty' }, 'No plan') : planList(view.todo)));
  }

  private drawChanges(files: readonly Change[], note: string): void {
    const added = files.reduce((sum, file) => sum + file.added, 0);
    const removed = files.reduce((sum, file) => sum + file.removed, 0);
    this.changes.setMeta(files.length === 0 ? '' : `${files.length} · +${added} −${removed}`);
    this.hooks.changed(files.map((file) => file.path));
    const rows = files.map((file) => {
      const at = file.path.lastIndexOf('/');
      const name = file.path.slice(at + 1);
      const dir = at < 0 ? '' : file.path.slice(0, at);
      const open = el('button', { type: 'button', class: 'fwa-row-main', 'data-path': file.path }, el('span', { class: 'fwa-row-name' }, name), el('span', { class: 'fwa-row-dir' }, dir), file.note === '' ? stat(file.added, file.removed) : el('span', { class: 'fwa-row-stat' }, file.note));
      open.addEventListener('click', () => this.hooks.openDiff(file.path));
      return el('li', { class: 'fwa-row' }, open);
    });
    const parts: HTMLElement[] = [];
    if (rows.length > 0) parts.push(el('ul', { class: 'fwa-rows', 'aria-label': 'Changed files' }, ...rows));
    else if (note === '') parts.push(el('p', { class: 'fwa-side-empty' }, 'No changes'));
    if (note !== '') parts.push(el('p', { class: 'fwa-side-empty' }, note));
    keepFocus(this.changes.body, () => this.changes.body.replaceChildren(...parts));
  }

  private drawTurns(): void {
    const turns = [...this.turnList].sort((a, b) => b.turn - a.turn);
    this.turns.setMeta(turns.length === 0 ? '' : String(turns.length));
    const rows = turns.map((turn) => {
      const undone = turn.state === 'Undone';
      const actions = [iconButton('diff', `Diff of turn ${turn.turn}`, { onClick: () => this.hooks.turnDiff(turn.turn) })];
      if (turn.rewindable && !undone) {
        actions.push(
          iconButton('rewind', `Rewind to turn ${turn.turn}…`, {
            onClick: () =>
              void confirmRewind(this.context, turn.turn, this.lastTurn()).then((done) => {
                if (done) this.refresh();
              }),
          }),
        );
      }
      return el(
        'li',
        { class: `fwa-row${undone ? ' turn-undone' : ''}`, 'data-turn': String(turn.turn) },
        el('span', { class: 'fwa-row-n' }, String(turn.turn)),
        el('span', { class: 'fwa-row-text' }, turn.opening === '' ? `Turn ${turn.turn}` : turn.opening, undone ? el('span', { class: 'fwa-row-dir' }, ' · undone') : ''),
        el('span', { class: 'fwa-row-actions' }, ...actions),
      );
    });
    keepFocus(this.turns.body, () => this.turns.body.replaceChildren(rows.length === 0 ? el('p', { class: 'fwa-side-empty' }, 'No turns') : el('ol', { class: 'fwa-rows', 'aria-label': 'Turns' }, ...rows)));
  }
}
