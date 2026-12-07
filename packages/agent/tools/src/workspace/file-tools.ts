// The typed file tools (T8): always present, executed in the workspace realm.

import { Count, LayerId, WorkspacePath, err, ok, parseUnifiedDiff, textPayload } from '@fwa/core';
import type { FileOp, Option, Result, ToolInvocation, ToolName } from '@fwa/core';
import { boolean, fields, integer, list, oneOf, optional, string } from '@fwa/codec';
import { coreTool, describe } from '../registry/definition.ts';
import type { CoreTool, ParseContext } from '../registry/definition.ts';

const GREP_MAX_MATCHES = 200;
const GREP_MAX_LINE = 400;
const LIST_MAX_DEPTH = 8;

function resolve(context: ParseContext, input: string): Result<WorkspacePath, string> {
  const resolved = WorkspacePath.resolve(context.workingDirectory, input);
  return resolved.ok ? ok(resolved.value) : err(`path "${input}": expected ${resolved.error.expected}`);
}

function file(tool: ToolName, op: FileOp): Result<ToolInvocation, string> {
  return ok({ kind: 'File', tool, op });
}

function countOf(value: number, what: string): Result<Count, string> {
  const parsed = Count.parse(value);
  return parsed.ok ? ok(parsed.value) : err(`${what}: expected ${parsed.error.expected}`);
}

function orElse<T>(option: Option<T>, fallback: T): T {
  return option.kind === 'Some' ? option.value : fallback;
}

interface ReadInput {
  readonly path: string;
  readonly offset: Option<number>;
  readonly limit: Option<number>;
}

const readFile = coreTool<ReadInput>(
  describe('read_file', 'ReadOnly', 'Read a file from the workspace. Returns the whole file, or `limit` lines starting at line `offset` (1-based) when either is given.'),
  fields<ReadInput>(
    { path: string, offset: optional(integer), limit: optional(integer) },
    { path: 'Path of the file. Relative paths resolve against the working directory.', offset: 'First line to read, 1-based.', limit: 'How many lines to read: 2000 when only offset is given.' },
  ),
  (input, context, tool) => {
    const path = resolve(context, input.path);
    if (!path.ok) return path;
    if (input.offset.kind === 'None' && input.limit.kind === 'None') {
      return file(tool, { kind: 'Read', path: path.value, range: { kind: 'Whole' } });
    }
    const from = orElse(input.offset, 1);
    const lines = orElse(input.limit, 2000);
    if (from < 1 || lines < 1) return err('offset and limit must be at least 1');
    return file(tool, { kind: 'Read', path: path.value, range: { kind: 'Lines', from, count: lines } });
  },
);

interface WriteInput {
  readonly path: string;
  readonly content: string;
}

const writeFile = coreTool<WriteInput>(
  describe(
    'write_file',
    'Mutating',
    'Create a file or replace its whole content. The parent directory must exist. To replace a file that exists, read it with `read_file` first: a write to a file you have not read, or that changed after you read it, is refused, and the refusal says which.',
  ),
  fields<WriteInput>({ path: string, content: string }, { path: 'Path of the file.', content: 'The complete new content.' }),
  (input, context, tool) => {
    const path = resolve(context, input.path);
    if (!path.ok) return path;
    return file(tool, { kind: 'Write', path: path.value, content: textPayload(input.content), mode: 'CreateOrOverwrite' });
  },
);

interface EditInput {
  readonly path: string;
  readonly old_text: string;
  readonly new_text: string;
  readonly replace_all: Option<boolean>;
}

const editFile = coreTool<EditInput>(
  describe(
    'edit_file',
    'Mutating',
    'Replace text in a file. `old_text` must occur exactly once unless `replace_all` is true. Fails without changing the file if it does not. Read the file with `read_file` first: an edit of a file you have not read, or that changed after you read it, is refused, and the refusal says which.',
  ),
  fields<EditInput>(
    { path: string, old_text: string, new_text: string, replace_all: optional(boolean) },
    { old_text: 'The exact text to replace.', new_text: 'What to put in its place.', replace_all: 'Replace every occurrence.' },
  ),
  (input, context, tool) => {
    const path = resolve(context, input.path);
    if (!path.ok) return path;
    if (input.old_text === '') return err('old_text must not be empty');
    return file(tool, {
      kind: 'Edit',
      path: path.value,
      find: input.old_text,
      replace: input.new_text,
      occurrence: orElse(input.replace_all, false) ? 'All' : 'ExactlyOne',
    });
  },
);

interface PatchInput {
  readonly patch: string;
}

const applyPatch = coreTool<PatchInput>(
  describe(
    'apply_patch',
    'Mutating',
    [
      'Apply a unified diff to one or more files at once, as `diff -u` or `git diff` writes it. Every file of the patch is changed, or none is.',
      'Each file starts with `--- old` and `+++ new` lines (`a/` and `b/` prefixes are allowed), then hunks that start with `@@ -start,count +start,count @@`.',
      'Create a file with `--- /dev/null`, delete one with `+++ /dev/null`, and rename one with `rename from` and `rename to` lines after a `diff --git` line.',
      'Context lines must match the file; a hunk may sit a few lines from where it says. If a hunk does not apply, nothing is changed and the error names the file and the hunk.',
      'Directories a new file needs are made. Read each file you change or delete with `read_file` first, as for `edit_file`.',
    ].join(' '),
  ),
  fields<PatchInput>({ patch: string }, { patch: 'The unified diff. Paths resolve against the working directory.' }),
  (input, context, tool) => {
    const files = parseUnifiedDiff(input.patch, (path) => resolve(context, path));
    return files.ok ? file(tool, { kind: 'Patch', files: files.value }) : err(`patch: ${files.error}`);
  },
);

interface ListInput {
  readonly path: string;
  readonly depth: Option<number>;
}

const listDir = coreTool<ListInput>(
  describe('list_dir', 'ReadOnly', `List a directory. \`depth\` is how many levels to descend (1 to ${LIST_MAX_DEPTH}; 1 when omitted).`),
  fields<ListInput>({ path: string, depth: optional(integer) }),
  (input, context, tool) => {
    const path = resolve(context, input.path);
    if (!path.ok) return path;
    const depth = orElse(input.depth, 1);
    if (depth < 1 || depth > LIST_MAX_DEPTH) return err(`depth must be between 1 and ${LIST_MAX_DEPTH}`);
    const parsed = countOf(depth, 'depth');
    if (!parsed.ok) return parsed;
    return file(tool, { kind: 'List', path: path.value, depth: parsed.value });
  },
);

interface GlobInput {
  readonly pattern: string;
  readonly base: Option<string>;
}

const glob = coreTool<GlobInput>(
  describe('glob', 'ReadOnly', 'Find files by pattern (`*`, `**`, `?`, `[abc]`, `{a,b}`), relative to `base` (the working directory when omitted).'),
  fields<GlobInput>({ pattern: string, base: optional(string) }),
  (input, context, tool) => {
    const base = resolve(context, orElse(input.base, '.'));
    if (!base.ok) return base;
    return file(tool, { kind: 'Glob', base: base.value, pattern: input.pattern });
  },
);

interface GrepInput {
  readonly pattern: string;
  readonly path: Option<string>;
  readonly glob: Option<string>;
  readonly case_insensitive: Option<boolean>;
}

const grep = coreTool<GrepInput>(
  describe('grep', 'ReadOnly', `Search file contents with a regular expression. Returns at most ${GREP_MAX_MATCHES} matching lines as path:line: text, and says if there were more.`),
  fields<GrepInput>(
    { pattern: string, path: optional(string), glob: optional(string), case_insensitive: optional(boolean) },
    { pattern: 'A JavaScript regular expression.', path: 'Directory or file to search; the working directory when omitted.', glob: 'Only search files matching this pattern.' },
  ),
  (input, context, tool) => {
    const base = resolve(context, orElse(input.path, '.'));
    if (!base.ok) return base;
    const maxMatches = countOf(GREP_MAX_MATCHES, 'max matches');
    const maxLineLength = countOf(GREP_MAX_LINE, 'max line length');
    if (!maxMatches.ok) return maxMatches;
    if (!maxLineLength.ok) return maxLineLength;
    return file(tool, {
      kind: 'Grep',
      base: base.value,
      pattern: input.pattern,
      caseSensitive: !orElse(input.case_insensitive, false),
      glob: input.glob.kind === 'Some' ? { kind: 'Matching', pattern: input.glob.value } : { kind: 'AllFiles' },
      limits: { maxMatches: maxMatches.value, maxLineLength: maxLineLength.value },
    });
  },
);

interface PathInput {
  readonly path: string;
}

const stat = coreTool<PathInput>(
  describe('stat', 'ReadOnly', 'Describe a file or directory: kind, size, modification time and content hash.'),
  fields<PathInput>({ path: string }),
  (input, context, tool) => {
    const path = resolve(context, input.path);
    return path.ok ? file(tool, { kind: 'Stat', path: path.value }) : path;
  },
);

const makeDir = coreTool<PathInput>(
  describe('make_dir', 'Mutating', 'Create a directory. Its parent must exist.'),
  fields<PathInput>({ path: string }),
  (input, context, tool) => {
    const path = resolve(context, input.path);
    return path.ok ? file(tool, { kind: 'MakeDirectory', path: path.value }) : path;
  },
);

interface RemoveInput {
  readonly path: string;
  readonly recursive: Option<boolean>;
}

const remove = coreTool<RemoveInput>(
  describe('remove', 'Mutating', 'Remove a file or directory. A non-empty directory needs `recursive`.'),
  fields<RemoveInput>({ path: string, recursive: optional(boolean) }),
  (input, context, tool) => {
    const path = resolve(context, input.path);
    return path.ok ? file(tool, { kind: 'Remove', path: path.value, recursive: orElse(input.recursive, false) }) : path;
  },
);

interface MoveInput {
  readonly from: string;
  readonly to: string;
}

const move = coreTool<MoveInput>(
  describe('move', 'Mutating', 'Move or rename a file or directory.'),
  fields<MoveInput>({ from: string, to: string }),
  (input, context, tool) => {
    const from = resolve(context, input.from);
    if (!from.ok) return from;
    const to = resolve(context, input.to);
    if (!to.ok) return to;
    return file(tool, { kind: 'Move', from: from.value, to: to.value });
  },
);

interface SnapshotInput {
  readonly label: string;
}

const snapshot = coreTool<SnapshotInput>(
  describe('snapshot', 'Mutating', 'Take a snapshot of the workspace. Returns a snapshot id that `rewind` accepts. Costs only what has changed.'),
  fields<SnapshotInput>({ label: string }),
  (input, _context, tool) => file(tool, { kind: 'Snapshot', label: input.label }),
);

interface RewindInput {
  readonly to: string;
}

const rewind = coreTool<RewindInput>(
  describe('rewind', 'Mutating', 'Return the workspace to a snapshot, discarding everything changed since.'),
  fields<RewindInput>({ to: string }, { to: 'A snapshot id returned by `snapshot`.' }),
  (input, _context, tool) => {
    const to = LayerId.parse(input.to);
    return to.ok ? file(tool, { kind: 'Rewind', to: to.value }) : err(`to: expected ${to.error.expected}`);
  },
);

interface TodoInput {
  readonly items: readonly { readonly text: string; readonly status: 'Pending' | 'InProgress' | 'Done' }[];
}

const todo = coreTool<TodoInput>(
  describe('todo', 'Mutating', 'Replace the todo list. It is kept across context compaction. Send the complete list every time.'),
  fields<TodoInput>({ items: list(fields({ text: string, status: oneOf(['Pending', 'InProgress', 'Done']) })) }),
  (input, _context, tool) => ok({ kind: 'Todo', tool, items: input.items }),
);

interface BlockedInput {
  readonly reason: string;
}

// Y1: no one is asked during a task. A task ends when it is done or when this says it cannot go on.
const blocked = coreTool<BlockedInput>(
  describe(
    'blocked',
    'ReadOnly',
    'End this task as blocked, when something you cannot work around stops it: a missing credential or file, a service that refuses, a requirement that contradicts another. No one is asked and nothing waits for an answer; the user reads your reason when they return. Say what blocks the task, what you saw that shows it (quote the tool result), and what else you tried. Try another approach first. Never use it to avoid work, and never instead of finishing. A stopping check may send you back.',
  ),
  fields<BlockedInput>({ reason: string }),
  (input, _context, tool) => ok({ kind: 'Blocked', tool, reason: input.reason }),
);

export const fileTools: readonly CoreTool[] = [readFile, writeFile, editFile, applyPatch, listDir, glob, grep, stat, makeDir, remove, move, snapshot, rewind, todo, blocked];
