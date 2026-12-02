import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ToolName, ToolSource } from '@fwa/core';
import type { ToolDescriptor } from '@fwa/core';
import { generatePrelude, generateStub, stubPath, typeOf } from '../src/index.ts';

function descriptor(name: string): ToolDescriptor {
  const tool = ToolName.parse(name);
  const source = ToolSource.parse('builtin');
  if (!tool.ok || !source.ok) throw new Error('bad test value');
  return {
    name: tool.value,
    source: source.value,
    description: "Read a file.\nIt's fast.",
    input: {
      kind: 'Fields',
      fields: [
        { name: 'path', shape: { kind: 'String' }, presence: 'Required', description: 'Path of the file.' },
        { name: 'limit', shape: { kind: 'Number' }, presence: 'Optional', description: '' },
        { name: 'mode', shape: { kind: 'Union', options: [{ kind: 'Literal', value: 'a' }, { kind: 'Literal', value: 'b' }] }, presence: 'Required', description: '' },
      ],
    },
    output: { kind: 'Unknown' },
    access: 'ReadOnly',
    polling: { kind: 'NotPolling' },
    loading: 'Upfront',
  };
}

test('a stub is a typed async function with the description as a doc comment', () => {
  const stub = generateStub(descriptor('read_file'));
  assert.equal(stubPath(descriptor('read_file')), '/tools/builtin/read_file.d.ts');
  assert.match(stub, /\* Read a file\.\n \* It's fast\./);
  assert.match(stub, /export declare function read_file\(input: \{\n  \/\*\* Path of the file\. \*\/\n  path: string;\n  limit\?: number;\n  mode: 'a' \| 'b';\n\}\): Promise<unknown>;/);
});

test('a tool with no declared output is typed unknown, explicitly (T5)', () => {
  assert.equal(typeOf({ kind: 'Unknown' }, ''), 'unknown');
  assert.equal(typeOf({ kind: 'List', item: { kind: 'Union', options: [{ kind: 'String' }, { kind: 'Number' }] } }, ''), '(string | number)[]');
});

test('the prelude is valid JavaScript and survives awkward descriptions', () => {
  const prelude = generatePrelude([descriptor('read_file')]);
  // Parses as a script; evaluating it needs the host-call primitive, which only the sandbox has.
  assert.doesNotThrow(() => new Function(prelude));
});

test('T4: a tool named like a discovery function is refused, so it cannot hide tools.search or tools.describe', () => {
  assert.throws(() => generatePrelude([descriptor('read_file'), descriptor('search')]), /"search".*tools\.search/);
  assert.throws(() => generatePrelude([descriptor('describe')]), /"describe".*tools\.describe/);
});

test('section 10: a tool named by a reserved word is refused with the reason, since its stub could not declare it', () => {
  for (const name of ['delete', 'new', 'import', 'class']) {
    assert.throws(() => generateStub(descriptor(name)), new RegExp(`"${name}": it is a reserved word`));
    assert.throws(() => generatePrelude([descriptor(name)]), /reserved word/);
  }
  assert.match(generateStub(descriptor('delete_file')), /export declare function delete_file\(/);
});
