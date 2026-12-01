// Code mode (section 10), the pure part: the discovery index, and the prelude
// that gives a program its `tools` object.

import type { ToolDescriptor } from '@fwa/core';
import { generateStub, quote } from '../stubs/stubs.ts';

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
