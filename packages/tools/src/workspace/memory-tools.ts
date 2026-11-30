// The memory tools (C6): notes kept as files in the configured memory
// directory. Its index is shown at the start of every epoch, so what is
// written here outlives compaction. Each tool becomes an ordinary file
// operation on a path inside that directory, and policy judges it as one.

import { Count, MEMORY_INDEX, WorkspacePath, err, ok, textPayload } from '@fwa/core';
import type { FileOp, Result, ToolInvocation, ToolName } from '@fwa/core';
import { fields, string } from '@fwa/codec';
import { coreTool, describe } from '../registry/definition.ts';
import type { CoreTool, ParseContext } from '../registry/definition.ts';

const NOTE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** A note is one file directly in the memory directory: its name is one plain segment. */
function notePath(context: ParseContext, name: string): Result<WorkspacePath, string> {
  if (context.memory.kind === 'NoMemory') return err('this configuration has no memory directory');
  if (!NOTE_NAME.test(name)) return err(`name "${name.slice(0, 80)}": expected one file name of letters, digits, dot, dash and underscore`);
  const resolved = WorkspacePath.resolve(context.memory.path, name);
  return resolved.ok ? ok(resolved.value) : err(`name "${name.slice(0, 80)}": expected ${resolved.error.expected}`);
}

function file(tool: ToolName, op: FileOp): Result<ToolInvocation, string> {
  return ok({ kind: 'File', tool, op });
}

interface NoteName {
  readonly name: string;
}

const nameDoc = `A file name in the memory directory, such as "build-commands.md". "${MEMORY_INDEX}" is the index.`;

const memoryRead = coreTool<NoteName>(
  describe('memory_read', 'ReadOnly', 'Read one note from the memory directory.'),
  fields<NoteName>({ name: string }, { name: nameDoc }),
  (input, context, tool) => {
    const path = notePath(context, input.name);
    return path.ok ? file(tool, { kind: 'Read', path: path.value, range: { kind: 'Whole' } }) : path;
  },
);

interface NoteWrite {
  readonly name: string;
  readonly content: string;
}

const memoryWrite = coreTool<NoteWrite>(
  describe(
    'memory_write',
    'Mutating',
    `Create a note in the memory directory or replace its whole content. Notes outlive compaction and later sessions on this workspace; the conversation does not. Only "${MEMORY_INDEX}" is shown to you at the start of every epoch, so keep it as a short index: one line for each note, saying what the note holds and when to read it.`,
  ),
  fields<NoteWrite>({ name: string, content: string }, { name: nameDoc, content: 'The complete new content.' }),
  (input, context, tool) => {
    const path = notePath(context, input.name);
    return path.ok ? file(tool, { kind: 'Write', path: path.value, content: textPayload(input.content), mode: 'CreateOrOverwrite' }) : path;
  },
);

const memoryList = coreTool<Record<never, never>>(
  describe('memory_list', 'ReadOnly', 'List the notes in the memory directory.'),
  fields<Record<never, never>>({}),
  (_input, context, tool) => {
    if (context.memory.kind === 'NoMemory') return err('this configuration has no memory directory');
    const depth = Count.parse(1);
    if (!depth.ok) return err('depth: not a count');
    return file(tool, { kind: 'List', path: context.memory.path, depth: depth.value });
  },
);

interface NoteRemove {
  readonly name: string;
}

const memoryRemove = coreTool<NoteRemove>(
  describe('memory_remove', 'Mutating', `Delete one note from the memory directory. Take its line out of "${MEMORY_INDEX}" as well.`),
  fields<NoteRemove>({ name: string }, { name: nameDoc }),
  (input, context, tool) => {
    const path = notePath(context, input.name);
    return path.ok ? file(tool, { kind: 'Remove', path: path.value, recursive: false }) : path;
  },
);

export const memoryTools: readonly CoreTool[] = [memoryRead, memoryWrite, memoryList, memoryRemove];

/** The names of the memory tools, for the check that a role holding one has a memory directory to use. */
export const MEMORY_TOOL_NAMES: readonly string[] = memoryTools.map((tool) => tool.descriptor.name);
