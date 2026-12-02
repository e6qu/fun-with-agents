// Code mode (section 10), the pure part: typed stubs generated from tool
// descriptors. Stubs are generated from `TypeShape`, never from a wire schema.

import type { ToolDescriptor, TypeShape } from '@fwa/core';

/** Any text as a single-quoted string literal, valid in both TypeScript and the prelude's JavaScript. */
export function quote(text: string): string {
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
    case 'Integer':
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
