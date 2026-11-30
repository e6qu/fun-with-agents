// The mind-map view as an outline (22.5): what an agent reads. One line per
// node, indented by depth, with the predicate that led to it.

import { absurd } from '@fwa/core';
import type { MapNode, MapOutput, MapVia } from './query.ts';

/** Labels are data and may hold anything. An outline keeps each on its own line. */
function oneLine(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ');
}

function viaText(via: MapVia): string {
  switch (via.kind) {
    case 'Root':
      return '';
    case 'Edge':
      switch (via.direction) {
        case 'Outgoing':
          return ` (${via.predicate} ->)`;
        case 'Incoming':
          return ` (<- ${via.predicate})`;
        default:
          return absurd(via.direction);
      }
    default:
      return absurd(via);
  }
}

function flagText(node: MapNode): string {
  switch (node.flag) {
    case 'FromUntrustedContent':
      return ' [from untrusted content]';
    case 'NotFlagged':
      return '';
    default:
      return absurd(node.flag);
  }
}

function writeLines(node: MapNode, depth: number, lines: string[]): void {
  lines.push(`${'  '.repeat(depth)}- ${oneLine(node.label)}${viaText(node.via)}${flagText(node)}`);
  for (const child of node.children) writeLines(child, depth + 1, lines);
}

/**
 * Renders a map tree as text. `(predicate ->)` means the parent is the subject
 * of the fact that led to the node; `(<- predicate)` means the node is.
 */
export function renderOutline(root: MapNode): string {
  const lines: string[] = [];
  writeLines(root, 0, lines);
  return lines.join('\n');
}

/** Renders the output of `facts.map`, saying so when the tree was cut at the result limit. */
export function renderMap(output: MapOutput): string {
  switch (output.kind) {
    case 'Complete':
      return renderOutline(output.root);
    case 'Truncated':
      return `${renderOutline(output.root)}\n(truncated at the result limit: map a node below, or follow fewer predicates)`;
    default:
      return absurd(output);
  }
}
