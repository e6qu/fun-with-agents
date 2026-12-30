// `diff` (30.3): what the calling agent changed in its own layer, so that it can
// review its work before it says it is done. It compares the same way `fwa diff`,
// the turn diffs and the client's layer diff do (`fileDiff`, through the host's
// walk of two layers); this module only chooses the files and bounds the output.
// It reads, and writes nothing: a large answer is offloaded by the core, as any
// tool's is. Its texts are kept short: the browser host's startup heap holds
// every one of them (3.8).

import { WorkspacePath, err, fileDiff, matchesPattern, mayRead, none, ok, patternProblem, protectsPath, some, statLine, statSummary, textPayload, utf8Encode } from '@fwa/core';
import type { DiffFile, DiffReview, FilePair, FileReview, NonEmptyArray, Option, Result, ToolRunOutcome } from '@fwa/core';
import { fields, integer, nonEmptyList, oneOf, optional, string, tagged } from '@fwa/codec';
import type { Codec } from '@fwa/codec';
import { agentTool, describe } from '../registry/definition.ts';
import type { AgentTool, CallContext } from '../registry/definition.ts';

/** What the caller's layer is compared against. */
export type DiffAgainst = { readonly kind: 'Base' } | { readonly kind: 'Turn'; readonly turn: number } | { readonly kind: 'Snapshot'; readonly name: string };

export type DiffFormat = 'Stat' | 'Patch';

/** The configuration's `diff` section: how many files, and how many bytes of them, one answer shows. */
export interface DiffBounds {
  readonly maxFiles: number;
  readonly maxBytes: number;
}

/** What `diff` needs from its host. */
export interface DiffHost {
  readonly diffSettings: {
    readonly bounds: DiffBounds;
    /** The patterns of the Hidden entries of `project.protectedPaths`: such a file is never shown (30.1). */
    readonly hidden: readonly string[];
  };
  /**
   * Visits each file the calling agent's layer changed since `against`, one at
   * a time, by its path under the working directory. Answers what was compared
   * against, in words, or why it cannot be compared.
   */
  readonly ownChanges: (call: CallContext, against: DiffAgainst, visit: (pair: FilePair) => void, review?: DiffReview) => Promise<Result<string, string>>;
}

interface DiffInput {
  readonly against: DiffAgainst;
  readonly paths: Option<NonEmptyArray<string>>;
  readonly format: DiffFormat;
}

const inputCodec: Codec<DiffInput> = fields<DiffInput>(
  {
    against: tagged<DiffAgainst, 'kind'>('kind', { Base: {}, Turn: { turn: integer }, Snapshot: { name: string } }),
    paths: optional(nonEmptyList(string)),
    format: oneOf(['Stat', 'Patch']),
  },
  { against: 'Base, Turn (with turn) or Snapshot (with name: an id or label).', paths: 'Globs under the working directory; all files when omitted.', format: 'Stat or Patch.' },
);

/** How one changed file is treated. */
export type DiffChoice = 'Shown' | 'NotAsked' | 'Hidden' | 'Unreadable';

/**
 * Builds one answer of `diff` from the changed files visited in order: each
 * file the choice shows is added whole while the bounds allow, and named with
 * its counts once they do not. Notes come first, as lines starting with "#", so
 * that a patch stays one `apply_patch` takes; for the same reason a binary
 * file of a patch is named there, never shown. Hidden and unreadable files are
 * only counted.
 */
export function diffAnswer(format: DiffFormat, bounds: DiffBounds, choose: (path: string) => DiffChoice): { readonly review: DiffReview; readonly visit: (pair: FilePair) => void; readonly render: (since: string) => string } {
  const shown: string[] = [];
  const leftOut: string[] = [];
  const binary: string[] = [];
  let bytes = 0;
  let hidden = 0;
  let unreadable = 0;
  let files = 0;
  let added = 0;
  let removed = 0;
  const select = (path: string): number | undefined => {
    const choice = choose(path);
    if (choice === 'Hidden') hidden++;
    if (choice === 'Unreadable') unreadable++;
    if (choice !== 'Shown') return undefined;
    // One extra character ensures a clipped patch always exceeds the
    // remaining byte budget. Only whole patches can enter the answer.
    return format === 'Stat' || shown.length >= bounds.maxFiles ? 0 : bounds.maxBytes - bytes + 1;
  };
  const accept = (pair: DiffFile, { text, counts }: FileReview): void => {
    files++;
    const change = pair.change.toLowerCase();
    if (counts.kind === 'Text') {
      added += counts.added;
      removed += counts.removed;
    } else if (format === 'Patch') {
      binary.push(`#   ${pair.path} (${change})`);
      return;
    }
    const part = format === 'Patch' ? text : statLine(pair.path, counts);
    const size = utf8Encode(part).length;
    if (shown.length < bounds.maxFiles && bytes + size <= bounds.maxBytes) {
      shown.push(part);
      bytes += size;
    } else leftOut.push(`#   ${pair.path} (${change}, ${counts.kind === 'Text' ? `+${counts.added} -${counts.removed}` : 'binary'})`);
  };
  const render = (since: string): string => {
    const notes = [files === 0 ? `# No changes since ${since}.` : `# Changed since ${since}: ${files} file(s), +${added} -${removed} lines.`];
    if (leftOut.length > 0) notes.push(`# Left out, past diff.maxFiles ${bounds.maxFiles} or diff.maxBytes ${bounds.maxBytes} (narrow with paths, or use Stat):`, ...leftOut);
    if (binary.length > 0) notes.push('# Binary, not shown:', ...binary);
    if (hidden > 0) notes.push(`# ${hidden} hidden by project.protectedPaths, not shown.`);
    if (unreadable > 0) notes.push(`# ${unreadable} your role may not read, not shown.`);
    return `${notes.join('\n')}\n${shown.join('')}${format === 'Stat' && files > 0 ? statSummary(files, added, removed) : ''}`;
  };
  // Older hosts supply complete pairs.
  const visit = (pair: FilePair): void => {
    if (select(pair.path) !== undefined) accept(pair, fileDiff(pair));
  };
  return { visit, render, review: { select, accept } };
}

/** The patterns, each relative to the working directory; one under it may be given whole. */
function patternsOf(input: NonEmptyArray<string>, workingDirectory: WorkspacePath): Result<readonly string[], string> {
  const prefix = workingDirectory === '/' ? '/' : `${workingDirectory}/`;
  const out: string[] = [];
  for (const given of input) {
    const pattern = !given.startsWith('/') ? given : given.startsWith(prefix) ? given.slice(prefix.length) : undefined;
    const problem = pattern === undefined ? `not under ${workingDirectory}` : patternProblem(pattern);
    if (pattern === undefined || problem !== undefined) return err(`paths: "${given}": ${problem}`);
    out.push(pattern);
  }
  return ok(out);
}

function chooser(call: CallContext, patterns: Option<readonly string[]>, hidden: readonly string[]): (path: string) => DiffChoice {
  return (path) => {
    if (patterns.kind === 'Some' && !patterns.value.some((pattern) => matchesPattern(pattern, path))) return 'NotAsked';
    if (hidden.some((pattern) => protectsPath(pattern, path))) return 'Hidden';
    // The same rule `read_file` is held to: what the role may not read, this does not show either.
    const full = WorkspacePath.resolve(call.parameters.workingDirectory, path);
    return full.ok && mayRead(call.parameters, full.value).ok ? 'Shown' : 'Unreadable';
  };
}

const DIFF_DESCRIPTION =
  "Show what you changed in your workspace since `against`: a unified diff (Patch) or one line per file (Stat). Call it to review your changes before you say a task is done or your work is merged. Base: where your layer started (the import, or the empty workspace if nothing was imported; for a spawned agent, its parent's files when it started). Turn n: the workspace as turn n opened (main agent only; refused if that turn has no snapshot). Snapshot: one you took, by id or label. A patch reversed is one apply_patch takes. Binary files are named, hidden ones never shown, files past the bounds only listed.";

export const diffTool: AgentTool<DiffHost> = agentTool<DiffInput, DiffHost>(describe('diff', 'ReadOnly', DIFF_DESCRIPTION), inputCodec, async (input, host, call): Promise<ToolRunOutcome> => {
  if (input.against.kind === 'Turn' && !(Number.isSafeInteger(input.against.turn) && input.against.turn >= 1)) return { kind: 'Failed', message: 'against.turn: turns are counted from 1' };
  const parsed = input.paths.kind === 'Some' ? patternsOf(input.paths.value, call.parameters.workingDirectory) : undefined;
  if (parsed !== undefined && !parsed.ok) return { kind: 'Failed', message: parsed.error };
  const answer = diffAnswer(input.format, host.diffSettings.bounds, chooser(call, parsed === undefined ? none : some(parsed.value), host.diffSettings.hidden));
  const since = await host.ownChanges(call, input.against, answer.visit, answer.review);
  return since.ok ? { kind: 'Succeeded', content: textPayload(answer.render(since.value)) } : { kind: 'Failed', message: since.error };
});
