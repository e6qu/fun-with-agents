// Working on a project (30.2, PJ2): instruction files found by name, the
// narrowing a skill's `allowed-tools` puts on its agent, and prompt templates
// as user commands. All of it is pure: the same configuration and the same
// text always give the same files, the same narrowing and the same message.

import type { ToolName, WorkspacePath } from '../base/brand.ts';
import { WorkspacePath as Path } from '../base/brand.ts';
import { err, ok } from '../base/result.ts';
import type { NonEmptyArray, Result } from '../base/result.ts';

// --- instruction files ------------------------------------------------------------------------

/**
 * Which instruction files are looked for by name (30.2). `WalkUp` looks in the
 * working directory and in every directory above it up to `root`, which is the
 * working directory itself when nothing above it is to be read.
 */
export type InstructionFiles =
  | { readonly kind: 'None' }
  | { readonly kind: 'WalkUp'; readonly names: NonEmptyArray<string>; readonly root: WorkspacePath };

/** A name an instruction file may have: one plain file name, such as AGENTS.md. */
export function isInstructionFileName(name: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name) && name !== '.' && name !== '..';
}

/**
 * The paths the walk reads, outermost directory first and, within one
 * directory, in the order the names are configured. A file nearer the working
 * directory comes later, so it is read as the more specific one. An error when
 * `root` is not the working directory or above it.
 */
export function instructionFilePaths(workingDirectory: WorkspacePath, files: InstructionFiles): Result<readonly WorkspacePath[], string> {
  if (files.kind === 'None') return ok([]);
  if (!Path.within(workingDirectory, files.root)) return err(`the walk's root ${files.root} is not the working directory ${workingDirectory} or a directory above it`);
  const directories: WorkspacePath[] = [workingDirectory];
  for (let at = workingDirectory; at !== files.root; ) {
    at = Path.parent(at);
    directories.unshift(at);
  }
  const paths: WorkspacePath[] = [];
  for (const directory of directories) {
    for (const name of files.names) {
      const path = Path.resolve(directory, name);
      if (!path.ok) return err(`${directory}/${name} is not a workspace path: expected ${path.error.expected}`);
      paths.push(path.value);
    }
  }
  return ok(paths);
}

/** What the model is told an instruction file is, beside its text (C5: the same path always gives the same words). */
export function instructionLabel(path: WorkspacePath): string {
  return `Project instructions from ${path}, for work under ${Path.parent(path)}; where files disagree, the one in the deeper directory applies`;
}

// --- skills in use ----------------------------------------------------------------------------

/**
 * The tools a loaded skill lets its agent use (30.2): all its role holds, or
 * only those named in its `allowed-tools`. Never more than the role holds: a
 * name the role does not hold grants nothing.
 */
export type SkillTools = { readonly kind: 'AllOfRole' } | { readonly kind: 'Only'; readonly tools: readonly ToolName[] };

/**
 * The narrowing in force for the rest of a turn: none, or the skills that
 * narrowed it and the tools all of them allow. Each skill loaded narrows
 * further; none widens.
 */
export type SkillScope =
  | { readonly kind: 'Unscoped' }
  | { readonly kind: 'Scoped'; readonly skills: NonEmptyArray<string>; readonly tools: readonly ToolName[] };

export const UNSCOPED: SkillScope = { kind: 'Unscoped' };

/** The scope after one more skill is loaded: the intersection of what was allowed and what the skill allows. */
export function narrowScope(scope: SkillScope, skill: string, tools: SkillTools): SkillScope {
  if (tools.kind === 'AllOfRole') return scope;
  if (scope.kind === 'Unscoped') return { kind: 'Scoped', skills: [skill], tools: tools.tools };
  return { kind: 'Scoped', skills: [...scope.skills, skill], tools: scope.tools.filter((tool) => tools.tools.includes(tool)) };
}

/**
 * Tools a skill in use never takes away: those that only read skills. Loading
 * another skill can only narrow the scope further, so they cannot widen it.
 */
export const SKILL_TOOLS: readonly string[] = ['skill_index', 'skill_load'];

/** Whether a call of `tool` is within the scope. The role's own policy is checked separately and first. */
export function scopeAllows(scope: SkillScope, tool: string): boolean {
  return scope.kind === 'Unscoped' || SKILL_TOOLS.includes(tool) || scope.tools.some((allowed) => allowed === tool);
}

// --- prompt templates -------------------------------------------------------------------------

/**
 * Where prompt templates are kept (30.2): none, or a workspace directory whose
 * `<name>.md` files are the commands `/name`.
 */
export type PromptTemplates = { readonly kind: 'None' } | { readonly kind: 'Directory'; readonly path: WorkspacePath };

/** A user command: `/name` and what follows it. */
export interface UserCommand {
  readonly name: string;
  readonly args: string;
}

/** The name a template is called by: its file name without `.md`. */
export function isTemplateName(name: string): boolean {
  return /^[a-z][a-z0-9_-]{0,63}$/.test(name);
}

/**
 * A line that is a command: `/name`, then nothing or white space and the
 * arguments. A line such as `/workspace/a.ts fails` is not one: the name
 * ends at white space, and a `/` inside it is not part of a name.
 */
export function parseUserCommand(line: string): Result<UserCommand, 'NotACommand'> {
  const match = /^\/([a-z][a-z0-9_-]{0,63})(?:\s+([\s\S]*))?$/.exec(line.trim());
  if (match === null) return err('NotACommand');
  return ok({ name: match[1] ?? '', args: (match[2] ?? '').trim() });
}

/**
 * What a line the user typed is: a command, or text to send. A line that
 * starts with `//` is text with the first `/` removed, so a message such as
 * "/tmp is full" can be sent as "//tmp is full" (30.2).
 */
export type UserLine = { readonly kind: 'Command'; readonly command: UserCommand } | { readonly kind: 'Text'; readonly text: string };

export function userLine(line: string): UserLine {
  if (line.trimStart().startsWith('//')) {
    const at = line.indexOf('/');
    return { kind: 'Text', text: line.slice(0, at) + line.slice(at + 1) };
  }
  const command = parseUserCommand(line);
  return command.ok ? { kind: 'Command', command: command.value } : { kind: 'Text', text: line };
}

/**
 * The arguments, split at white space. A double-quoted run is one argument,
 * without its quotes; `\"` inside it is a quote. An unclosed quote is an error.
 */
export function splitArguments(args: string): Result<readonly string[], string> {
  const out: string[] = [];
  let at = 0;
  while (at < args.length) {
    const char = args[at];
    if (char === ' ' || char === '\t' || char === '\n' || char === '\r') {
      at += 1;
      continue;
    }
    if (char === '"') {
      let text = '';
      let end = at + 1;
      for (; end < args.length && args[end] !== '"'; end++) {
        if (args[end] === '\\' && args[end + 1] === '"') end += 1;
        text += args[end];
      }
      if (end >= args.length) return err(`the quote opened at character ${at + 1} is not closed`);
      out.push(text);
      at = end + 1;
      continue;
    }
    let end = at;
    while (end < args.length && !/\s/.test(args[end] ?? '')) end += 1;
    out.push(args.slice(at, end));
    at = end;
  }
  return ok(out);
}

/**
 * The message a template gives for these arguments. `$ARGUMENTS` is all of
 * them as typed; `$1` to `$9` are each one; `$$` is a dollar sign. A template
 * that uses `$n` needs at least n arguments, and one given more arguments than
 * it uses, when it uses none, refuses them rather than drop them.
 */
export function expandTemplate(name: string, template: string, args: string): Result<string, string> {
  const split = splitArguments(args);
  if (!split.ok) return split;
  const given = split.value;
  let highest = 0;
  let usesAll = false;
  for (const match of template.matchAll(/\$(\$|ARGUMENTS|[1-9])/g)) {
    if (match[1] === 'ARGUMENTS') usesAll = true;
    else if (match[1] !== '$') highest = Math.max(highest, Number(match[1]));
  }
  if (given.length < highest) return err(`/${name} takes ${highest} argument${highest === 1 ? '' : 's'} and was given ${given.length}`);
  if (!usesAll && given.length > highest) return err(`/${name} takes ${highest === 0 ? 'no arguments' : `at most ${highest} argument${highest === 1 ? '' : 's'}`} and was given ${given.length}`);
  return ok(template.replace(/\$(\$|ARGUMENTS|[1-9])/g, (_whole, key: string) => (key === '$' ? '$' : key === 'ARGUMENTS' ? args : (given[Number(key) - 1] ?? ''))));
}
