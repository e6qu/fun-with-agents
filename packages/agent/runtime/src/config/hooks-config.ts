// Command hooks and the hooks file (26.4, D52). A command hook is a line for
// the realm's shell, run as a program of the agent's own; the hooks file is
// the JSON form another harness keeps its hooks in, read once at start into
// the same declarations as the hooks written in this configuration. What
// that form can say and this design cannot do is refused with the reason,
// never dropped.

import { HookName, ToolPattern, commandHookAllowedAt, err, isNonEmpty, ok } from '@fwa/core';
import type { Count, HookFilter, HookPoint, NonEmptyArray, Result, Scope } from '@fwa/core';
import { string, tagged, wire } from '@fwa/codec';
import type { Codec } from '@fwa/codec';
import type { Config } from './config.ts';

/** How long a command hook may run: its role's program limit, or less (D52). */
export type CommandTimeout = { readonly kind: 'RoleLimit' } | { readonly kind: 'Seconds'; readonly seconds: Count };

/** A command line run in the realm, as the agent's role, in the agent's layer (D52). */
export interface CommandHookConfig {
  readonly kind: 'Command';
  readonly name: HookName;
  readonly points: NonEmptyArray<HookPoint>;
  readonly filter: HookFilter;
  /**
   * A command for the realm's shell (T8). The event is in `$FWA_HOOK_EVENT`
   * as JSON. Exit 0 allows, and what it prints is added to the context; exit 2
   * denies with what it wrote to stderr; any other end is a failed hook (H4).
   */
  readonly command: string;
  readonly timeout: CommandTimeout;
}

export const commandTimeout: Codec<CommandTimeout> = tagged<CommandTimeout, 'kind'>('kind', {
  RoleLimit: {},
  Seconds: { seconds: wire.count },
});

/** Where the hooks file is, if there is one. It is read once, when the session starts. */
export type HooksFileSetting = { readonly kind: 'None' } | { readonly kind: 'File'; readonly path: string };

export const hooksFileSetting: Codec<HooksFileSetting> = tagged<HooksFileSetting, 'kind'>('kind', {
  None: {},
  File: { path: string },
});

/** Reads the hooks file. A host with no files of its own refuses, with the reason. */
export type HooksFileReader = (path: string) => Result<string, string>;

/** For hosts that have no file system of their own: the hooks are written in the configuration. */
export const NO_HOOKS_FILE: HooksFileReader = (path) =>
  err(`hooksFile names ${path}, and this host reads no hooks file; write the hooks in "hooks" and set hooksFile to {"kind": "None"}`);

/** What a command hook must agree with; the shared checks (names, filters) are the configuration's. */
export function checkCommandHook(hook: CommandHookConfig): readonly string[] {
  const problems: string[] = [];
  const at = `hook "${hook.name}"`;
  for (const point of hook.points) {
    if (!commandHookAllowedAt(point)) {
      problems.push(`${at} is a command hook at ${point}; a command hook attaches only at the tool-call, compaction and stop points (BeforeToolCall, AfterToolCall, BeforeCompaction, AfterCompaction, BeforeStop, SubagentStop)`);
    }
  }
  if (hook.command.trim() === '') problems.push(`${at}: command is empty`);
  if (hook.timeout.kind === 'Seconds' && hook.timeout.seconds < 1) problems.push(`${at}: timeout.seconds must be at least 1`);
  return problems;
}

/** The hooks of the file, added after those of the configuration, so they run after them. */
export function withHooksFile(config: Config, read: HooksFileReader): Result<Config, NonEmptyArray<string>> {
  const setting = config.hooksFile;
  if (setting.kind === 'None') return ok(config);
  if (!setting.path.startsWith('/')) return err([`hooksFile.path "${setting.path}" must be an absolute path`]);
  const text = read(setting.path);
  if (!text.ok) return err([text.error]);
  const hooks = hooksFromFile(text.value);
  if (!hooks.ok) {
    const [first, ...rest] = hooks.error;
    const where = (problem: string): string => `hooks file ${setting.path}: ${problem}`;
    return err([where(first), ...rest.map(where)]);
  }
  return ok({ ...config, hooks: [...config.hooks, ...hooks.value] });
}

// --- the file's form ---------------------------------------------------------------------------

/** The file's events and the points they are (26.4). An event not here has no point in this design. */
const EVENTS: readonly (readonly [string, HookPoint])[] = [
  ['PreToolUse', 'BeforeToolCall'],
  ['PostToolUse', 'AfterToolCall'],
  ['UserPromptSubmit', 'UserPromptSubmit'],
  ['Stop', 'BeforeStop'],
  ['SubagentStop', 'SubagentStop'],
  ['SessionStart', 'SessionStart'],
  ['SessionEnd', 'SessionEnd'],
  ['PreCompact', 'BeforeCompaction'],
  ['PostCompact', 'AfterCompaction'],
  ['Notification', 'Notification'],
];

/** The other harness's tool names and this one's. A name already this harness's is kept as it is. */
const TOOL_NAMES: readonly (readonly [string, string])[] = [
  ['Bash', 'shell'],
  ['Read', 'read_file'],
  ['Write', 'write_file'],
  ['Edit', 'edit_file'],
  ['MultiEdit', 'edit_file'],
  ['Glob', 'glob'],
  ['Grep', 'grep'],
  ['LS', 'list_dir'],
  ['WebFetch', 'web_fetch'],
  ['Task', 'spawn'],
  ['TodoWrite', 'todo'],
];

const POINTS_WITH_TOOLS: readonly HookPoint[] = ['BeforeToolCall', 'AfterToolCall'];

function isObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * A matcher is a regular expression there; here it is names and globs. The
 * forms that mean the same are taken: `A|B`, `.*` for "anything", an empty
 * matcher or `*` for every tool. Any other expression is refused rather than
 * guessed at.
 */
function toolScope(matcher: string): Result<Scope<ToolPattern>, string> {
  const trimmed = matcher.trim();
  if (trimmed === '' || trimmed === '*' || trimmed === '.*') return ok({ kind: 'Any' });
  const patterns: ToolPattern[] = [];
  for (const part of trimmed.split('|')) {
    const name = part.trim();
    const mapped = TOOL_NAMES.find(([theirs]) => theirs === name)?.[1] ?? name.replaceAll('.*', '*');
    if (name.startsWith('mcp__')) return err(`matcher "${matcher}" names a tool of a server this harness does not have ("${name}")`);
    const pattern = ToolPattern.parse(mapped);
    if (!pattern.ok) return err(`matcher "${matcher}": "${name}" is neither a tool this harness knows by another name nor a tool name or glob (only names, "|", "*", "?" and ".*" are read; other regular expressions are not)`);
    if (!patterns.includes(pattern.value)) patterns.push(pattern.value);
  }
  return isNonEmpty(patterns) ? ok({ kind: 'Only', values: patterns }) : ok({ kind: 'Any' });
}

/** Why a field the file may hold is not taken. */
function refusedField(key: string): string {
  switch (key) {
    case 'async':
      return 'a hook here is always awaited: its verdict is part of the log (H7)';
    case 'statusMessage':
      return 'there is no status line here for it to be shown in';
    case 'once':
      return 'a hook here runs every time its point is reached, so a replay sees the same hooks';
    case 'shell':
      return 'a command hook runs in the realm\'s own shell (T8), never on the host';
    default:
      return 'it is not part of a command hook';
  }
}

function commandHook(event: string, point: HookPoint, group: number, index: number, raw: unknown, tools: Scope<ToolPattern>): Result<CommandHookConfig, string> {
  const at = `${event}[${group}].hooks[${index}]`;
  if (!isObject(raw)) return err(`${at} is not an object`);
  const type = raw['type'];
  if (type === 'http') return err(`${at} is an HTTP hook; hooks here make no requests of their own: every request goes through the egress proxy, and no hook runs on the host`);
  if (type === 'prompt' || type === 'agent') return err(`${at} is a "${type}" hook; a model's judgement at a hook is a decision hook here (27.4), written in "hooks"`);
  if (type !== 'command') return err(`${at}: type must be "command"`);
  for (const key of Object.keys(raw)) {
    if (key !== 'type' && key !== 'command' && key !== 'timeout') return err(`${at}.${key} is not taken: ${refusedField(key)}`);
  }
  const command = raw['command'];
  if (typeof command !== 'string') return err(`${at}.command must be text`);
  const timeout = raw['timeout'];
  let limit: CommandTimeout = { kind: 'RoleLimit' };
  if (timeout !== undefined) {
    const seconds = typeof timeout === 'number' ? wire.count.read(timeout, `${at}.timeout`) : err({ path: `${at}.timeout`, expected: 'a whole number of seconds', found: typeof timeout });
    if (!seconds.ok) return err(`${at}.timeout must be a whole number of seconds`);
    limit = { kind: 'Seconds', seconds: seconds.value };
  }
  const name = HookName.parse(`file-${event.toLowerCase()}-${group + 1}-${index + 1}`);
  if (!name.ok) return err(`${at}: no hook name can be made for it`);
  return ok({ kind: 'Command', name: name.value, points: [point], filter: { tools, roles: { kind: 'Any' }, hosts: { kind: 'Any' } }, command, timeout: limit });
}

/**
 * The hooks a file declares, each a command hook named for where it is in the
 * file (`file-pretooluse-1-2` is the second hook of the first group of
 * PreToolUse). Every problem is reported, not only the first.
 */
export function hooksFromFile(text: string): Result<readonly CommandHookConfig[], NonEmptyArray<string>> {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (cause) {
    return err([`is not JSON: ${cause instanceof Error ? cause.message : 'malformed text'}`]);
  }
  if (!isObject(raw)) return err(['is not a JSON object']);
  const problems: string[] = [];
  const hooks: CommandHookConfig[] = [];
  for (const key of Object.keys(raw)) {
    if (key !== 'hooks') problems.push(`"${key}" is not taken: only "hooks" is read from this file; the rest of a harness's settings are this configuration's to give`);
  }
  const events = raw['hooks'];
  if (!isObject(events)) problems.push('"hooks" must be an object of events');
  else {
    for (const [event, groups] of Object.entries(events)) {
      const point = EVENTS.find(([name]) => name === event)?.[1];
      if (point === undefined) {
        problems.push(`event "${event}" has no hook point here; the events read are ${EVENTS.map(([name]) => name).join(', ')}`);
        continue;
      }
      if (!Array.isArray(groups)) {
        problems.push(`${event} must be a list of matcher groups`);
        continue;
      }
      groups.forEach((group: unknown, groupIndex) => {
        if (!isObject(group)) {
          problems.push(`${event}[${groupIndex}] is not an object`);
          return;
        }
        for (const key of Object.keys(group)) {
          if (key !== 'matcher' && key !== 'hooks') problems.push(`${event}[${groupIndex}].${key} is not taken: a group has a matcher and its hooks`);
        }
        const matcher = group['matcher'];
        let tools: Scope<ToolPattern> = { kind: 'Any' };
        if (matcher !== undefined) {
          if (typeof matcher !== 'string') {
            problems.push(`${event}[${groupIndex}].matcher must be text`);
            return;
          }
          const scope = toolScope(matcher);
          if (!scope.ok) {
            problems.push(`${event}[${groupIndex}]: ${scope.error}`);
            return;
          }
          if (scope.value.kind === 'Only' && !POINTS_WITH_TOOLS.includes(point)) {
            problems.push(`${event}[${groupIndex}] has a matcher, and ${event} is not about a tool call`);
            return;
          }
          tools = scope.value;
        }
        const entries = group['hooks'];
        if (!Array.isArray(entries)) {
          problems.push(`${event}[${groupIndex}].hooks must be a list`);
          return;
        }
        entries.forEach((entry: unknown, index) => {
          const hook = commandHook(event, point, groupIndex, index, entry, tools);
          if (hook.ok) hooks.push(hook.value);
          else problems.push(hook.error);
        });
      });
    }
  }
  return isNonEmpty(problems) ? err(problems) : ok(hooks);
}

