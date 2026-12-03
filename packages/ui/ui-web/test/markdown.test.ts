// The agent's prose as a tree (DESIGN 32.1): what the renderer reads as
// Markdown, and what it never reads as markup.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inlineText, parseInline, parseMarkdown } from '../src/pure/index.ts';
import type { Block, Inline } from '../src/pure/index.ts';

/** Every link in a tree, wherever it is nested. */
function links(nodes: readonly Inline[]): string[] {
  return nodes.flatMap((node) => (node.kind === 'Link' ? [node.href, ...links(node.children)] : node.kind === 'Text' || node.kind === 'Code' ? [] : links(node.children)));
}

function blockLinks(blocks: readonly Block[]): string[] {
  return blocks.flatMap((block) => (block.kind === 'Code' ? [] : block.kind === 'List' ? block.items.flatMap(links) : links(block.children)));
}

test('32.1: a <script> in the agent\'s text stays the characters it is, in prose and in code', () => {
  assert.deepEqual(parseMarkdown('<script>alert(1)</script>'), [{ kind: 'Paragraph', children: [{ kind: 'Text', text: '<script>alert(1)</script>' }] }]);
  assert.deepEqual(parseMarkdown('Run `<img src=x onerror=alert(1)>` now'), [
    {
      kind: 'Paragraph',
      children: [
        { kind: 'Text', text: 'Run ' },
        { kind: 'Code', text: '<img src=x onerror=alert(1)>' },
        { kind: 'Text', text: ' now' },
      ],
    },
  ]);
  assert.deepEqual(parseMarkdown('```html\n<script>alert(1)</script>\n```'), [{ kind: 'Code', language: 'html', text: '<script>alert(1)</script>' }]);
});

test('32.1: HTML entities are not decoded: &amp; stays five characters', () => {
  assert.deepEqual(parseInline('&amp; &lt;b&gt; &#60;'), [{ kind: 'Text', text: '&amp; &lt;b&gt; &#60;' }]);
});

test('32.1: a link is kept only when it goes to http or https; a javascript: link keeps its words and loses its address', () => {
  assert.deepEqual(parseInline('See [the docs](https://example.com/docs).'), [
    { kind: 'Text', text: 'See ' },
    { kind: 'Link', href: 'https://example.com/docs', children: [{ kind: 'Text', text: 'the docs' }] },
    { kind: 'Text', text: '.' },
  ]);
  assert.deepEqual(links(parseInline('<http://example.com/a>')), ['http://example.com/a']);
  for (const text of [
    '[click](javascript:alert(1))',
    '[click](JAVASCRIPT:alert(1))',
    '[click](  javascript:void  )',
    '[click](data:text/html,hi)',
    '[click](vbscript:x)',
    '[click](//example.com)',
    '[click](https://example.com/"onmouseover=x)',
    '<javascript:alert(1)>',
  ]) {
    const nodes = parseInline(text);
    assert.deepEqual(links(nodes), [], text);
    if (text.startsWith('[')) assert.ok(inlineText(nodes).startsWith('click'), `the words are kept: ${text}`);
  }
  assert.equal(inlineText(parseInline('[click](javascript:void)')), 'click');
  assert.deepEqual(parseInline('[click](javascript:alert(1)) then'), [{ kind: 'Text', text: 'click' }, { kind: 'Text', text: ' then' }], 'the address ends at the parenthesis that closes it');
  assert.deepEqual(links(parseInline('[f](https://example.com/f(1))')), ['https://example.com/f(1)']);
  // Inside other marks too.
  assert.deepEqual(blockLinks(parseMarkdown('- **[a](javascript:x)**\n- _[b](https://example.com)_')), ['https://example.com']);
});

test('32.1: emphasis nests: bold holding italics, both at once, and an underscore inside a word is a letter', () => {
  assert.deepEqual(parseInline('**bold _and italic_ text**'), [
    {
      kind: 'Strong',
      children: [
        { kind: 'Text', text: 'bold ' },
        { kind: 'Emphasis', children: [{ kind: 'Text', text: 'and italic' }] },
        { kind: 'Text', text: ' text' },
      ],
    },
  ]);
  assert.deepEqual(parseInline('***both***'), [{ kind: 'Strong', children: [{ kind: 'Emphasis', children: [{ kind: 'Text', text: 'both' }] }] }]);
  assert.deepEqual(parseInline('snake_case_name'), [{ kind: 'Text', text: 'snake_case_name' }]);
  assert.deepEqual(parseInline('2 * 3 * 4'), [{ kind: 'Text', text: '2 * 3 * 4' }], 'a star with space after it is arithmetic');
  assert.deepEqual(parseInline('**not `**` closed**'), [
    {
      kind: 'Strong',
      children: [
        { kind: 'Text', text: 'not ' },
        { kind: 'Code', text: '**' },
        { kind: 'Text', text: ' closed' },
      ],
    },
  ]);
  assert.deepEqual(parseInline('\\*plain\\*'), [{ kind: 'Text', text: '*plain*' }]);
});

test('32.1: headings, lists and fenced code are read as blocks; a fence left open runs to the end', () => {
  const text = '## Plan\n\n1. Read\n2. Write\n   more\n\n- one\n- two\n\nA line\nand the next\n\n```py\nprint(1)\n';
  assert.deepEqual(parseMarkdown(text), [
    { kind: 'Heading', level: 2, children: [{ kind: 'Text', text: 'Plan' }] },
    { kind: 'List', ordered: true, start: 1, items: [[{ kind: 'Text', text: 'Read' }], [{ kind: 'Text', text: 'Write\nmore' }]] },
    { kind: 'List', ordered: false, start: 1, items: [[{ kind: 'Text', text: 'one' }], [{ kind: 'Text', text: 'two' }]] },
    { kind: 'Paragraph', children: [{ kind: 'Text', text: 'A line\nand the next' }] },
    { kind: 'Code', language: 'py', text: 'print(1)\n' },
  ]);
});
