// The prompt of a terminal the reader types into (DESIGN 32.5): one line,
// with the directory it runs in before it. Enter runs the line, Up and Down
// step through the commands run before, and Ctrl+C stops the command that
// runs, or drops the line when none runs. Ctrl+C with text selected in the
// line copies it, as everywhere else in a page.

import { el, uid } from '../dom/dom.ts';
import { button } from './button.ts';

export interface TerminalPromptOptions {
  /** The input's name, such as "Command for Terminal 1". */
  readonly label: string;
  /** Ids of elements that describe the prompt, read after its name. */
  readonly describedBy?: readonly string[];
  readonly onRun: (line: string) => void;
  /** Ctrl+C, or the Stop button, while a command runs. */
  readonly onStop: () => void;
  /** Up or Down: the text the line shows next, given what it shows now. */
  readonly onHistory: (key: 'Up' | 'Down', line: string) => string;
}

export class TerminalPrompt {
  readonly element: HTMLElement;
  readonly input: HTMLInputElement;
  private readonly prompt: HTMLElement;
  private readonly stop: HTMLButtonElement;
  private readonly state: HTMLElement;
  private running = false;

  constructor(options: TerminalPromptOptions) {
    const id = uid('fwa-terminal-input');
    const stateId = `${id}-state`;
    this.prompt = el('span', { class: 'fwa-terminal-prompt', 'aria-hidden': 'true' });
    this.input = el('input', {
      id,
      class: 'fwa-terminal-input',
      type: 'text',
      autocomplete: 'off',
      autocapitalize: 'off',
      spellcheck: 'false',
      enterkeyhint: 'go',
      'aria-label': options.label,
      'aria-describedby': [stateId, ...(options.describedBy ?? [])].join(' '),
    });
    this.state = el('span', { id: stateId, class: 'fwa-terminal-state' });
    this.stop = button('Stop', { variant: 'quiet', onClick: () => options.onStop() });
    this.stop.classList.add('fwa-terminal-stop');
    this.stop.hidden = true;
    this.element = el('div', { class: 'fwa-terminal-line' }, this.prompt, this.input, this.stop, this.state);
    this.input.addEventListener('keydown', (event) => {
      if (event.isComposing) return;
      if (event.key === 'Enter' && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) {
        event.preventDefault();
        options.onRun(this.input.value);
        return;
      }
      if ((event.key === 'ArrowUp' || event.key === 'ArrowDown') && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) {
        event.preventDefault();
        this.input.value = options.onHistory(event.key === 'ArrowUp' ? 'Up' : 'Down', this.input.value);
        this.input.setSelectionRange(this.input.value.length, this.input.value.length);
        return;
      }
      if (event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey && event.key.toLowerCase() === 'c') {
        // Text selected in the line is copied, as the browser does.
        if (this.input.selectionStart !== this.input.selectionEnd) return;
        event.preventDefault();
        if (this.running) options.onStop();
        else this.input.value = '';
      }
    });
  }

  /** The text before the line: where the next command runs. */
  setPrompt(text: string): void {
    this.prompt.textContent = text;
  }

  /** Whether a command runs: the Stop button shows, and the prompt says so in words. */
  setRunning(running: boolean, said: string): void {
    this.running = running;
    this.stop.hidden = !running;
    this.state.textContent = said;
    this.element.classList.toggle('fwa-terminal-line--running', running);
  }

  /** Gives the line the focus. */
  focus(): void {
    this.input.focus();
  }
}
