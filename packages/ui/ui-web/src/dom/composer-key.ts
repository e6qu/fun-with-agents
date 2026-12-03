import type { ComposerKey } from '../pure/composer-key.ts';

/** The parts of a key event that decide what a message box does with it. */
export function composerKey(event: KeyboardEvent): ComposerKey {
  // Safari ends a composition with a keydown whose isComposing is false and whose keyCode is 229.
  return { key: event.key, shift: event.shiftKey, alt: event.altKey, composing: event.isComposing || event.keyCode === 229 };
}
