// The tool registry: the one parser for tool arguments, whether they come
// from a model or from code (19.2).

import type { Payload, ToolDescriptor, ToolInvocation } from '@fwa/core';
import type { BuiltinTool, ParseContext } from './definition.ts';

export interface ToolRegistry<H> {
  readonly descriptors: readonly ToolDescriptor[];
  readonly find: (name: string) => BuiltinTool<H> | undefined;
  /** Parses a call. An unknown tool or arguments that do not parse become `Invalid`, with the reason. */
  readonly parse: (name: string, args: Payload, context: ParseContext) => ToolInvocation;
}

export function createRegistry<H>(tools: readonly BuiltinTool<H>[]): ToolRegistry<H> {
  const byName = new Map<string, BuiltinTool<H>>();
  for (const tool of tools) {
    if (byName.has(tool.descriptor.name)) throw new Error(`tool "${tool.descriptor.name}" is registered twice`);
    byName.set(tool.descriptor.name, tool);
  }
  return {
    descriptors: tools.map((tool) => tool.descriptor),
    find: (name) => byName.get(name),
    parse: (name, args, context) => {
      const tool = byName.get(name);
      if (tool === undefined) return { kind: 'Invalid', tool: name, args, problem: `there is no tool named "${name}"` };
      return tool.parse(args, context);
    },
  };
}
