// What a named sandbox decides about names, settings and the sessions in it
// (section 28), and how it tells a session what happened to the working tree
// they share. Pure: the sandbox process and the command line carry it out.

import { none, some } from '@fwa/core';
import type { Option } from '@fwa/core';

/** A sandbox's name: also the name of its directory, so nothing that could leave that directory. */
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function sandboxNameProblem(name: string): Option<string> {
  return NAME.test(name) ? none : some(`"${name}" is not a sandbox name: 1 to 64 letters, digits, ".", "_" or "-", starting with a letter or digit`);
}

/**
 * The longest path a Unix-domain socket may have on Linux, the end byte not
 * counted. A longer one cannot be listened on, so a sandbox whose socket would
 * be longer is refused when it is made.
 */
export const SOCKET_PATH_LIMIT = 107;

/**
 * The settings of the realm a sandbox runs, fixed when it is made from the
 * configuration given then (12: sandbox parameters). A session joins only a
 * sandbox whose settings are those of its own configuration.
 */
export interface SandboxSettings {
  readonly workingDirectory: string;
  readonly maxFileBytes: number;
  readonly maxLayerDepth: number;
  readonly pageCacheBytes: number;
  readonly processKillGraceMs: number;
  /** How the workspace cuts content into chunks (6.2): a session that cut differently would store what it shares differently. */
  readonly chunking: { readonly minBytes: number; readonly averageBytes: number; readonly maxBytes: number };
}

/** Each setting in which a session's configuration differs from the sandbox's, said as both are. */
export function settingsDifferences(sandbox: SandboxSettings, session: SandboxSettings): readonly string[] {
  const keys: readonly ('workingDirectory' | 'maxFileBytes' | 'maxLayerDepth' | 'pageCacheBytes' | 'processKillGraceMs')[] = [
    'workingDirectory',
    'maxFileBytes',
    'maxLayerDepth',
    'pageCacheBytes',
    'processKillGraceMs',
  ];
  const shown = (value: string | number): string => (typeof value === 'string' ? `"${value}"` : String(value));
  const differences = keys
    .filter((key) => sandbox[key] !== session[key])
    .map((key) => `${key} is ${shown(sandbox[key])} in the sandbox and ${shown(session[key])} in this session's configuration`);
  const sizes: readonly ('minBytes' | 'averageBytes' | 'maxBytes')[] = ['minBytes', 'averageBytes', 'maxBytes'];
  for (const size of sizes) {
    if (sandbox.chunking[size] !== session.chunking[size]) {
      differences.push(`chunking.${size} is ${sandbox.chunking[size]} in the sandbox and ${session.chunking[size]} in this session's configuration`);
    }
  }
  return differences;
}

/** A session as the sessions sharing a sandbox are told of it. */
export interface MemberName {
  readonly directory: string;
  readonly session: string;
}

export function describeMember(member: MemberName): string {
  return `session "${member.session}" in ${member.directory}`;
}

function others(members: readonly MemberName[]): string {
  return members.length === 0 ? 'no other session' : members.map(describeMember).join('; ');
}

/** What a session's main agent is told the first time it joins a sandbox. */
export function joinedNotice(sandbox: string, members: readonly MemberName[]): string {
  return (
    `This session works in sandbox "${sandbox}", whose working tree other sessions may share (so far: ${others(members)}). ` +
    'A file another session writes there is there for this one at once, the last write to a file wins, and a rewind of the tree by any session changes it for all of them.'
  );
}

export interface RewindDone {
  readonly sandbox: string;
  readonly to: string;
  /** Some of the paths it changed back, and how many there were. */
  readonly paths: readonly string[];
  readonly total: number;
}

function changed(rewind: RewindDone): string {
  if (rewind.total === 0) return 'No file had changed since then.';
  const named = rewind.paths.join(', ');
  return rewind.total > rewind.paths.length ? `${rewind.total} paths changed back, among them: ${named}.` : `The paths changed back: ${named}.`;
}

/** What every other session in the sandbox is told of a rewind of the tree they share. */
export function rewoundByOther(rewind: RewindDone, by: MemberName): string {
  return `${describeMember(by)} rewound the working tree of sandbox "${rewind.sandbox}", which this session shares, to snapshot ${rewind.to}. ${changed(rewind)} Read again what you rely on.`;
}

/** What the rewinding session's own log records of it. */
export function rewoundBySelf(rewind: RewindDone, told: readonly MemberName[]): string {
  return `This rewind of the working tree of sandbox "${rewind.sandbox}" to snapshot ${rewind.to} changed it for every session in the sandbox; told: ${others(told)}. ${changed(rewind)}`;
}
