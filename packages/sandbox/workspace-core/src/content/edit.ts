// Text edit: find and replace with a stated expectation about how often the
// text occurs.

import type { EditOccurrence } from '@fwa/core';

export type EditOutcome =
  | { readonly kind: 'Edited'; readonly text: string; readonly replacements: number }
  | { readonly kind: 'NoMatch' }
  | { readonly kind: 'Ambiguous'; readonly matches: number }
  | { readonly kind: 'EmptyFind' };

function countOccurrences(text: string, find: string): number {
  let count = 0;
  let from = text.indexOf(find);
  while (from >= 0) {
    count++;
    from = text.indexOf(find, from + find.length);
  }
  return count;
}

/** Occurrences are counted without overlap, left to right. `replace` is inserted literally. */
export function applyEdit(text: string, find: string, replace: string, occurrence: EditOccurrence): EditOutcome {
  if (find === '') return { kind: 'EmptyFind' };
  const matches = countOccurrences(text, find);
  if (matches === 0) return { kind: 'NoMatch' };
  if (occurrence === 'ExactlyOne' && matches > 1) return { kind: 'Ambiguous', matches };
  return { kind: 'Edited', text: text.split(find).join(replace), replacements: matches };
}
