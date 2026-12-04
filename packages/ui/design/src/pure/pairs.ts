// The colour pairs the design system uses, each with the contrast it must
// meet (DESIGN 32.1): text 4.5:1 (WCAG 1.4.3), large text and the parts of a
// control or a graphic 3:1 (1.4.3 large, 1.4.11). The test of the tokens
// computes every pair in both themes, and fails on a colour token that is in
// no pair unless it is listed as decorative here with the reason.

export type PairKind = 'text' | 'large-text' | 'ui';

export interface Pair {
  readonly foreground: string;
  readonly background: string;
  readonly kind: PairKind;
}

export const MINIMUM: { readonly text: number; readonly 'large-text': number; readonly ui: number } = { text: 4.5, 'large-text': 3, ui: 3 };

/** Tokens no pair needs, and why. */
export const DECORATIVE: ReadonlyMap<string, string> = new Map([
  ['--color-border', 'separates areas that are told apart by their content; a control is bounded by --color-border-strong'],
  ['--color-term-border', 'separates program runs, which are told apart by their prompt line'],
]);

function every(kind: PairKind, foregrounds: readonly string[], backgrounds: readonly string[]): Pair[] {
  return foregrounds.flatMap((foreground) => backgrounds.map((background) => ({ foreground, background, kind })));
}

const SURFACES = ['--color-bg', '--color-surface', '--color-island', '--color-surface-sunken', '--color-surface-raised', '--color-selected', '--color-hover'];
const TONES = ['--color-success', '--color-warning', '--color-danger', '--color-info'];

export const PAIRS: readonly Pair[] = [
  // Text, muted text, links and tone text on every surface.
  ...every('text', ['--color-text', '--color-text-muted', '--color-accent', ...TONES], SURFACES),
  // A badge or notice: its tone's text, and plain text, on its tone's background.
  ...TONES.flatMap((tone) => every('text', [tone, '--color-text', '--color-text-muted'], [`${tone}-bg`])),
  ...every('text', ['--color-text', '--color-text-muted'], ['--color-neutral-bg']),
  // Diffs: the line's text and its mark on the line's background.
  ...every('text', ['--color-text', '--color-text-muted'], ['--color-diff-added', '--color-diff-removed']),
  // A primary button.
  { foreground: '--color-text-on-accent', background: '--color-accent', kind: 'text' },
  { foreground: '--color-text-on-accent', background: '--color-accent-strong', kind: 'text' },
  // A tooltip.
  { foreground: '--color-tooltip-text', background: '--color-tooltip-bg', kind: 'text' },
  // The terminal.
  ...every('text', ['--color-term-text', '--color-term-muted', '--color-term-prompt', '--color-term-success', '--color-term-danger', '--color-term-warning'], ['--color-term-bg']),
  // The bounds of controls, focus rings and selection marks against what is around them.
  ...every('ui', ['--color-border-strong', '--color-focus', '--color-accent'], SURFACES),
  { foreground: '--color-term-focus', background: '--color-term-bg', kind: 'ui' },
  // The workbench's chrome: the top bar, the strip and the status bar sit on it.
  ...every('text', ['--color-text', '--color-text-muted', '--color-accent', '--color-warning', '--color-danger'], ['--color-chrome']),
  ...every('ui', ['--color-border-strong', '--color-focus', '--color-accent', '--color-success'], ['--color-chrome']),
  { foreground: '--color-focus', background: '--color-term-bg', kind: 'ui' },
  // Graphs: a node's box, and each kind of edge, against the page and the node.
  ...every('ui', ['--color-graph-node-border'], ['--color-bg', '--color-graph-node']),
  ...every('ui', ['--color-edge-structural', '--color-edge-data', '--color-edge-mail', '--color-edge-workspace', '--color-edge-review', '--color-edge-lineage'], ['--color-bg', '--color-surface']),
  // A status dot against the badge it sits in.
  ...TONES.flatMap((tone) => every('ui', [tone], [`${tone}-bg`])),
];
