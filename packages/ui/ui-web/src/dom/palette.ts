// Jump to (Ctrl+K, DESIGN 32.3): one field that finds an agent, a file, a
// view or an action of the page, in a modal dialog over the page.

import { Combobox, el } from '@fwa/design';
import { matchJump } from '../pure/jump.ts';
import type { JumpEntry } from '../pure/jump.ts';

const MATCHES = 12;

export class Palette {
  private readonly dialog: HTMLDialogElement;
  private readonly combobox: Combobox;

  constructor(entries: () => readonly JumpEntry[], onChoose: (entry: JumpEntry) => void) {
    this.combobox = new Combobox({
      label: 'Jump to',
      search: (text) => matchJump(entries(), text, MATCHES).map((entry) => ({ id: entry.id, label: entry.label, detail: entry.keys === '' ? entry.detail : entry.keys })),
      onChoose: (id) => {
        const entry = entries().find((candidate) => candidate.id === id);
        this.dialog.close();
        if (entry !== undefined) onChoose(entry);
      },
    });
    this.dialog = el('dialog', { class: 'palette', 'aria-label': 'Jump to', id: 'palette' }, this.combobox.element);
    // A click on the backdrop, outside the box, closes it.
    this.dialog.addEventListener('click', (event) => {
      if (event.target === this.dialog) this.dialog.close();
    });
    document.body.append(this.dialog);
  }

  /** Removes the dialog from the body (`Page.dispose`). */
  dispose(): void {
    this.dialog.remove();
  }

  open(): void {
    if (this.dialog.open) return;
    this.combobox.input.value = '';
    this.dialog.showModal();
    this.combobox.input.focus();
  }
}
