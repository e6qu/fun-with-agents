// A graph of boxes and lines, drawn as SVG from positions the caller works out
// (DESIGN 32.2: the graph is a widget the keyboard moves through). The boxes
// are buttons in one group with one in the tab order; the arrows move to the
// nearest box in their direction, Home and End to the first and last, and
// Enter or Space opens one. The lines are drawn for the eye; each is also a
// button in the list of links below the drawing, which is the graph's text
// alternative for what the lines say.

import { spatialKey } from '../pure/keys.ts';
import { el, focusedWithin, svg, uid } from '../dom/dom.ts';
import type { Tone } from './button.ts';

export interface GraphNode {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly title: string;
  readonly subtitle: string;
  readonly tone: Tone;
  /**
   * Read after the box's name, which is its title and subtitle as shown (WCAG
   * 2.5.3): what the box is in full, as its title may be shortened to fit.
   */
  readonly description: string;
  readonly dashed?: boolean;
}

export interface GraphEdge {
  readonly id: string;
  /** The SVG path the line follows. */
  readonly path: string;
  /** The kind of line, which picks its colour and dash: `structural`, `data`, `mail`, `workspace`, `review` or `lineage`. */
  readonly kind: string;
  readonly arrow: boolean;
  /** What the line says, in words, for the list of links. */
  readonly description: string;
}

export interface GraphOptions {
  readonly label: string;
  readonly onOpenNode: (id: string) => void;
  readonly onOpenEdge: (id: string) => void;
  /** The heading of the list of links. */
  readonly linksLabel?: string;
}

export class GraphView {
  readonly element: HTMLElement;
  private readonly options: GraphOptions;
  private readonly drawing: HTMLElement;
  private readonly links: HTMLDetailsElement;
  private active: string | undefined;
  private placed: { readonly id: string; readonly x: number; readonly y: number }[] = [];
  private readonly arrowId: string;

  constructor(options: GraphOptions) {
    this.options = options;
    this.arrowId = uid('fwa-arrow');
    this.drawing = el('div', { class: 'fwa-graph-scroll' });
    this.links = el('details', { class: 'fwa-graph-links' });
    this.element = el('div', { class: 'fwa-graph' }, this.drawing, this.links);
  }

  update(width: number, height: number, nodes: readonly GraphNode[], edges: readonly GraphEdge[]): void {
    const had = focusedWithin(this.drawing)?.closest('[data-key]')?.getAttribute('data-key') ?? undefined;
    const linksOpen = this.links.open;
    const hadLink = focusedWithin(this.links)?.getAttribute('data-key') ?? undefined;
    const picture = svg('svg', { class: 'fwa-graph-svg', viewBox: `0 0 ${width} ${height}`, width: String(width), height: String(height), role: 'group', 'aria-label': this.options.label, 'aria-roledescription': 'graph' });
    picture.append(svg('defs', {}, svg('marker', { id: this.arrowId, viewBox: '0 0 8 8', refX: '7', refY: '4', markerWidth: '7', markerHeight: '7', orient: 'auto-start-reverse' }, svg('path', { d: 'M 0 0 L 8 4 L 0 8 z', class: 'fwa-graph-arrowhead' }))));
    for (const edge of edges) {
      const line = svg('path', { d: edge.path, class: `fwa-graph-edge fwa-edge-${edge.kind}`, fill: 'none', 'aria-hidden': 'true', ...(edge.arrow ? { 'marker-end': `url(#${this.arrowId})` } : {}) });
      line.addEventListener('click', () => this.options.onOpenEdge(edge.id));
      picture.append(line);
    }
    this.placed = nodes.map((node) => ({ id: node.id, x: node.x + node.width / 2, y: node.y + node.height / 2 }));
    if (this.active === undefined || !nodes.some((node) => node.id === this.active)) this.active = nodes[0]?.id;
    // The descriptions are HTML the boxes point to: an SVG `desc` would be read as visible text by some checkers.
    const descriptions = el('div', { class: 'fwa-visually-hidden' });
    for (const node of nodes) {
      const describedBy = uid('fwa-graph-description');
      descriptions.append(el('span', { id: describedBy }, node.description));
      const group = svg('g', {
        class: `fwa-graph-node fwa-tone-${node.tone}${node.dashed === true ? ' fwa-graph-node--dashed' : ''}`,
        transform: `translate(${node.x} ${node.y})`,
        role: 'button',
        tabindex: node.id === this.active ? '0' : '-1',
        'aria-label': `${node.title} ${node.subtitle}`,
        'aria-describedby': describedBy,
        'data-key': node.id,
      });
      group.append(
        svg('rect', { class: 'fwa-graph-focus', x: '-4', y: '-4', width: String(node.width + 8), height: String(node.height + 8), rx: '9' }),
        svg('rect', { class: 'fwa-graph-box', width: String(node.width), height: String(node.height), rx: '6' }),
        // One text, with a space between its lines, so that its words read as the name does.
        svg('text', {}, svg('tspan', { x: '10', y: '21', class: 'fwa-graph-title' }, node.title), ' ', svg('tspan', { x: '10', y: '40', class: 'fwa-graph-subtitle' }, node.subtitle)),
      );
      group.addEventListener('click', () => this.options.onOpenNode(node.id));
      group.addEventListener('focus', () => this.makeActive(node.id));
      group.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          // Space would also scroll the page.
          event.preventDefault();
          this.options.onOpenNode(node.id);
          return;
        }
        const next = spatialKey(this.placed, node.id, event.key);
        if (next === undefined) return;
        event.preventDefault();
        this.focus(next);
      });
      picture.append(group);
    }
    this.drawing.replaceChildren(picture, descriptions);

    const list = el('ul', { class: 'fwa-graph-link-list' });
    for (const edge of edges) {
      const open = el('button', { type: 'button', class: 'fwa-button fwa-button--link', 'data-key': edge.id }, edge.description);
      open.addEventListener('click', () => this.options.onOpenEdge(edge.id));
      list.append(el('li', {}, el('span', { class: `fwa-graph-swatch fwa-edge-${edge.kind}`, 'aria-hidden': 'true' }), open));
    }
    this.links.replaceChildren(el('summary', {}, `${this.options.linksLabel ?? 'The links, as a list'} (${edges.length})`), edges.length === 0 ? el('p', {}, 'There are no links.') : list);
    this.links.open = linksOpen;
    if (had !== undefined) this.focus(nodes.some((node) => node.id === had) ? had : this.active);
    if (hadLink !== undefined) {
      for (const button of list.querySelectorAll<HTMLElement>('[data-key]')) if (button.getAttribute('data-key') === hadLink) button.focus();
    }
  }

  /** Moves the focus to a box. */
  focus(id: string | undefined): void {
    if (id === undefined) return;
    const target = [...this.drawing.querySelectorAll<SVGGElement>('.fwa-graph-node')].find((node) => node.getAttribute('data-key') === id);
    if (target === undefined) return;
    this.makeActive(id);
    target.focus();
  }

  private makeActive(id: string): void {
    this.active = id;
    for (const node of this.drawing.querySelectorAll<SVGGElement>('.fwa-graph-node')) node.setAttribute('tabindex', node.getAttribute('data-key') === id ? '0' : '-1');
  }
}
