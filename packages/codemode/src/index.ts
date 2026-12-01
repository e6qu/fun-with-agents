// Code mode (section 10), the pure part: typed stubs generated from tool
// descriptors, the discovery index, and the prelude that gives a program its
// `tools` object. Stubs are generated from `TypeShape`, never from a wire schema.

import type { ToolDescriptor, TypeShape } from '@fwa/core';

function quote(text: string): string {
  let out = "'";
  for (const ch of text) {
    if (ch === "'" || ch === '\\') out += `\\${ch}`;
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === ' ') out += '\\u2028';
    else if (ch === ' ') out += '\\u2029';
    else out += ch;
  }
  return `${out}'`;
}

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function propertyName(name: string): string {
  return IDENTIFIER.test(name) ? name : quote(name);
}

/** A TypeScript type for a shape. `Unknown` is written as `unknown`, explicitly (T5). */
export function typeOf(shape: TypeShape, indent: string): string {
  switch (shape.kind) {
    case 'String':
      return 'string';
    case 'Number':
      return 'number';
    case 'Boolean':
      return 'boolean';
    case 'Literal':
      return quote(shape.value);
    case 'List': {
      const item = typeOf(shape.item, indent);
      return shape.item.kind === 'Union' ? `(${item})[]` : `${item}[]`;
    }
    case 'Fields': {
      if (shape.fields.length === 0) return '{}';
      const inner = `${indent}  `;
      const lines = shape.fields.map((field) => {
        const doc = field.description === '' ? '' : `${inner}/** ${field.description.replaceAll('*/', '* /')} */\n`;
        return `${doc}${inner}${propertyName(field.name)}${field.presence === 'Optional' ? '?' : ''}: ${typeOf(field.shape, inner)};`;
      });
      return `{\n${lines.join('\n')}\n${indent}}`;
    }
    case 'Union':
      return shape.options.map((option) => typeOf(option, indent)).join(' | ');
    case 'Unknown':
      return 'unknown';
  }
}

/** Where a tool's stub lives on the read-only `/tools` mount. */
export function stubPath(descriptor: ToolDescriptor): string {
  return `/tools/${descriptor.source}/${descriptor.name}.d.ts`;
}

/** The `.d.ts` text for one tool: its description as a doc comment, input type and return type. */
export function generateStub(descriptor: ToolDescriptor): string {
  const doc = descriptor.description
    .split('\n')
    .map((line) => ` * ${line.replaceAll('*/', '* /')}`)
    .join('\n');
  return [
    `/**`,
    doc,
    ` *`,
    ` * ${descriptor.access === 'ReadOnly' ? 'Read-only: may run in parallel with other read-only calls.' : 'Mutating: applied one at a time, in call order.'}`,
    ` */`,
    `export declare function ${descriptor.name}(input: ${typeOf(descriptor.input, '')}): Promise<${typeOf(descriptor.output, '')}>;`,
    '',
  ].join('\n');
}

export interface StubFile {
  readonly path: string;
  readonly text: string;
}

export function generateStubs(descriptors: readonly ToolDescriptor[]): readonly StubFile[] {
  return descriptors.map((descriptor) => ({ path: stubPath(descriptor), text: generateStub(descriptor) }));
}

/** The discovery functions on `tools` (T4). A tool with one of these names would replace it. */
const DISCOVERY = ['search', 'describe'];

/**
 * JavaScript evaluated before a program runs. It defines `tools`: one async
 * function per tool, plus `tools.search(query)` and `tools.describe(name)` for
 * discovery (T4). Every tool function is a host call; nothing runs in the
 * sandbox on the tool's behalf.
 */
export function generatePrelude(descriptors: readonly ToolDescriptor[]): string {
  for (const descriptor of descriptors) {
    if (DISCOVERY.includes(descriptor.name)) throw new Error(`a tool may not be named "${descriptor.name}": in code mode that name is tools.${descriptor.name}, the discovery function (T4)`);
  }
  const index = descriptors.map(
    (descriptor) => `{name:${quote(descriptor.name)},source:${quote(descriptor.source)},description:${quote(descriptor.description)},stub:${quote(generateStub(descriptor))}}`,
  );
  return `(function () {
  var call = globalThis.__hostCallAsync;
  delete globalThis.__hostCallAsync;
  delete globalThis.__hostCallSync;
  var index = [${index.join(',')}];
  var tools = {};
  function invoke(name, input) {
    return call(name, JSON.stringify(input === undefined ? {} : input)).then(function (text) {
      try { return JSON.parse(text); } catch (e) { return text; }
    });
  }
  index.forEach(function (entry) {
    tools[entry.name] = function (input) { return invoke(entry.name, input); };
  });
  tools.search = function (query) {
    var words = String(query).toLowerCase().split(/\\s+/).filter(function (w) { return w !== ''; });
    return Promise.resolve(index.filter(function (entry) {
      var text = (entry.name + ' ' + entry.description).toLowerCase();
      return words.every(function (w) { return text.indexOf(w) >= 0; });
    }).map(function (entry) { return { name: entry.name, source: entry.source, description: entry.description }; }));
  };
  tools.describe = function (name) {
    var found = index.filter(function (entry) { return entry.name === name; })[0];
    return found === undefined ? Promise.reject(new Error('there is no tool named "' + name + '"')) : Promise.resolve(found.stub);
  };
  Object.freeze(tools);
  Object.defineProperty(globalThis, 'tools', { value: tools, writable: false, configurable: false });
})();`;
}
