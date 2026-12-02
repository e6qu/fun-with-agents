import assert from 'node:assert/strict';
import { test } from 'node:test';
import { frontMatterValue, parseFrontMatter } from '../src/index.ts';
import type { FrontMatter, WithFrontMatter } from '../src/index.ts';

function matter(text: string): FrontMatter {
  const parsed = parseFrontMatter(text);
  assert.ok(parsed.ok, JSON.stringify(parsed));
  assert.ok(parsed.value.kind === 'FrontMatter');
  return parsed.value.matter;
}

function refused(text: string): string {
  const parsed = parseFrontMatter(text);
  assert.ok(!parsed.ok, `accepted: ${text}`);
  return `${parsed.error.path}: expected ${parsed.error.expected}`;
}

test('30.2: front matter is split from the body, and each kind of value the Agent Skills format uses is read', () => {
  const text = [
    '---',
    'name: review',
    'quoted: "a: b \\"c\\""',
    "single: 'it''s'",
    '# a comment line',
    'flow: [read_file, "edit_file", \'x, y\']',
    'block:',
    '  - one',
    '  - "two"',
    'folded: >-',
    '  first',
    '  second',
    '',
    '  third',
    'literal: |',
    '  line one',
    '  line two',
    'metadata:',
    '  author: someone',
    '  version: "1.0"',
    'empty:',
    'comment: text # not part of it',
    '---',
    '',
    'The body.',
    '---',
    'A rule in the body is body.',
  ].join('\n');
  const parsed = parseFrontMatter(text);
  assert.ok(parsed.ok);
  const expected: WithFrontMatter = {
    kind: 'FrontMatter',
    matter: {
      entries: [
        ['name', { kind: 'Text', text: 'review' }],
        ['quoted', { kind: 'Text', text: 'a: b "c"' }],
        ['single', { kind: 'Text', text: "it's" }],
        ['flow', { kind: 'List', items: ['read_file', 'edit_file', 'x, y'] }],
        ['block', { kind: 'List', items: ['one', 'two'] }],
        ['folded', { kind: 'Text', text: 'first second\nthird' }],
        ['literal', { kind: 'Text', text: 'line one\nline two' }],
        ['metadata', { kind: 'Map', entries: [['author', 'someone'], ['version', '1.0']] }],
        ['empty', { kind: 'Text', text: '' }],
        ['comment', { kind: 'Text', text: 'text' }],
      ],
    },
    body: 'The body.\n---\nA rule in the body is body.',
  };
  assert.deepEqual(parsed.value, expected);
  assert.deepEqual(frontMatterValue(parsed.value.kind === 'FrontMatter' ? parsed.value.matter : { entries: [] }, 'block'), { kind: 'List', items: ['one', 'two'] });
});

test('30.2: a file that does not open with --- has no front matter; a byte order mark, CRLF lines and a closing ... are accepted', () => {
  assert.deepEqual(parseFrontMatter('# Title\n---\nname: x'), { ok: true, value: { kind: 'NoFrontMatter', body: '# Title\n---\nname: x' } });
  assert.deepEqual(parseFrontMatter(''), { ok: true, value: { kind: 'NoFrontMatter', body: '' } });
  assert.deepEqual(matter('\ufeff---\r\nname: x\r\n...\r\nbody').entries, [['name', { kind: 'Text', text: 'x' }]]);
});

test('30.2: what is outside the supported part of YAML is refused with its line, never guessed at', () => {
  assert.equal(refused('---\nname: x\n'), 'line 1: expected a line "---" that closes the front matter');
  assert.equal(refused('---\nname: x\nname: y\n---'), 'line 3: expected each key once; "name" is written again');
  assert.equal(refused('---\n  indented: x\n---'), 'line 2: expected a line "key: value", the key at the start of the line');
  assert.equal(refused('---\nname: &anchor x\n---'), 'line 2: expected plain text, or text in quotes');
  assert.equal(refused('---\nname: {a: b}\n---'), 'line 2: expected plain text, or text in quotes');
  assert.equal(refused('---\nname: a: b\n---'), 'line 2: expected plain text, or text in quotes');
  assert.equal(refused('---\nname: "open\n---'), 'line 2: expected a closing double quote');
  assert.equal(refused('---\nname: "a\\q"\n---'), 'line 2: expected an escape of \\", \\\\, \\/, \\n or \\t');
  assert.equal(refused('---\nlist: [a, b\n---'), 'line 2: expected a list closed with ] on the same line');
  assert.equal(refused('---\nlist: [a, , b]\n---'), 'line 2: expected an item between commas');
  assert.equal(refused('---\nname: x\n  more: y\n---'), 'line 3: expected nothing indented under "name", which has its value on its own line');
  assert.equal(refused('---\nblock:\n  - a\n  b\n---'), 'line 4: expected a list item, "- item"');
  assert.equal(refused('---\nmap:\n  a: b\n  a: c\n---'), 'line 4: expected each key once; "a" is written again');
  assert.equal(refused('---\nmap:\n  a:\n    b: c\n---'), 'line 3: expected an indented line "key: value"');
  assert.equal(refused('---\nfolded: >\n---'), 'line 2: expected indented lines after a block scalar');
});
