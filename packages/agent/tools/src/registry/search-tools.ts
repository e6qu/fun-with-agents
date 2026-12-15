// Progressive discovery of tools (T4): a deferred tool's definition is not in
// the request until the model has searched for it. The search itself is pure,
// over the host's manifest; the core then makes the matching definitions part
// of the next request and records which were loaded.

import { err, ok } from '@fwa/core';
import type { ToolDescriptor, ToolName } from '@fwa/core';
import { fields, string } from '@fwa/codec';
import { coreTool, describe } from './definition.ts';
import type { CoreTool } from './definition.ts';

interface SearchInput {
  readonly query: string;
}

/** The words of a query: lower-case runs of letters and digits. */
function wordsOf(query: string): readonly string[] {
  return query
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word !== '');
}

/** The deferred tools whose name, source or description holds every word, by name. */
export function matchDeferredTools(manifest: readonly ToolDescriptor[], query: string): readonly ToolName[] {
  const words = wordsOf(query);
  if (words.length === 0) return [];
  return manifest
    .filter((descriptor) => {
      if (descriptor.loading !== 'Deferred') return false;
      const text = `${descriptor.name} ${descriptor.source} ${descriptor.description}`.toLowerCase();
      return words.every((word) => text.includes(word));
    })
    .map((descriptor) => descriptor.name)
    .sort();
}

/** `manifest` is every other tool of the host: the search covers those among them that are deferred. */
export function toolSearch(manifest: readonly ToolDescriptor[], preferExact = false): CoreTool {
  return coreTool<SearchInput>(
    describe(
      'tool_search',
      'ReadOnly',
      'Find tools that are not loaded yet, such as those of connected servers. Every word of the query must occur in a tool\'s name, source or description. The tools found can be called from your next turn; the answer lists them.',
    ),
    fields<SearchInput>({ query: string }, { query: 'Words to look for, such as a server name or what the tool does.' }),
    (input, _context, tool) => {
      if (wordsOf(input.query).length === 0) return err('query: give at least one word');
      const matches = matchDeferredTools(manifest, input.query);
      // A local model looking up "stat" should not have to load every tool
      // whose description happens to include "state" in the same turn.
      const exact = preferExact ? matches.find((name) => name === input.query.trim()) : undefined;
      return ok({ kind: 'LoadTools', tool, query: input.query, tools: exact === undefined ? matches : [exact] });
    },
  );
}
