/**
 * What a key press in a message box does. Enter sends, as in other coding agents; Shift+Enter starts a new line.
 * Ctrl+Enter and Cmd+Enter send too. An Enter that ends an input method's composition (a CJK word being chosen)
 * never sends: it commits the word.
 */
export type ComposerKey = {
  readonly key: string;
  readonly shift: boolean;
  readonly alt: boolean;
  /** The input method is composing, or the browser says the key belongs to it (key code 229). */
  readonly composing: boolean;
};

export type ComposerAction = 'Send' | 'Type';

export function composerAction(press: ComposerKey): ComposerAction {
  if (press.key !== 'Enter' || press.composing) return 'Type';
  if (press.shift || press.alt) return 'Type';
  return 'Send';
}

/** The help line under a message box. */
export const COMPOSER_HELP = 'Enter sends. Shift+Enter starts a new line.';
