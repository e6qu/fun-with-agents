// The agent's prose drawn as elements (DESIGN 32.1). The tree comes from the
// pure renderer; here each node becomes an element made by `createElement`
// with its words as text nodes, so nothing the agent wrote is read as HTML.

import { codeBlock, el } from '@fwa/design';
import { parseMarkdown } from '../pure/markdown.ts';
import type { Block, Inline } from '../pure/markdown.ts';

/** Markdown as a block of prose, in the design system's prose styles. */
export function markdown(text: string, className = ''): HTMLElement {
  const box = el('div', { class: className === '' ? 'fwa-prose' : `fwa-prose ${className}` });
  box.append(...parseMarkdown(text).map(block));
  return box;
}

function block(node: Block): HTMLElement {
  switch (node.kind) {
    case 'Paragraph':
      return el('p', {}, ...node.children.map(inline));
    case 'Heading':
      // The conversation's own headings are h2 and h3; the agent's sit below them, at their level within the message.
      return el(headingTag(node.level), {}, ...node.children.map(inline));
    case 'List': {
      const items = node.items.map((children) => el('li', {}, ...children.map(inline)));
      if (!node.ordered) return el('ul', {}, ...items);
      return el('ol', node.start === 1 ? {} : { start: String(node.start) }, ...items);
    }
    case 'Code':
      return codeBlock(node.text, node.language === '' ? 'Code' : `Code in ${node.language}`, node.language === '' ? {} : { language: node.language });
  }
}

function headingTag(level: 1 | 2 | 3 | 4 | 5 | 6): 'h4' | 'h5' | 'h6' {
  return level <= 2 ? 'h4' : level <= 4 ? 'h5' : 'h6';
}

function inline(node: Inline): Node {
  switch (node.kind) {
    case 'Text':
      return document.createTextNode(node.text);
    case 'Code':
      return el('code', {}, node.text);
    case 'Strong':
      return el('strong', {}, ...node.children.map(inline));
    case 'Emphasis':
      return el('em', {}, ...node.children.map(inline));
    case 'Link':
      // The address is shown on hover, since the words may not say where the link goes.
      return el('a', { href: node.href, rel: 'noopener noreferrer', target: '_blank', title: node.href }, ...node.children.map(inline));
  }
}
