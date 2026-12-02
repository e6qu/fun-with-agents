// `diff` (30.3): what the calling agent changed in its own layer, so that it can
// review its work before it says it is done. It compares the same way `fwa diff`,
// the turn diffs and the client's layer diff do (`fileDiff`, through the host's
// walk of two layers); this module only chooses the files and bounds the output.
// It reads, and writes nothing: a large answer is offloaded by the core, as any
// tool's is.

import { WorkspacePath, err, fileDiff, matchesPattern, mayRead, ok, patternProblem, statLine, statSummary, textPayload, utf8Encode } from '@fwa/core';
import type { FilePair, LineCounts, NonEmptyArray, Option, Result, ToolRunOutcome } from '@fwa/core';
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
  readonly ownChanges: (call: CallContext, against: DiffAgainst, visit: (pair: FilePair) => void) => Promise<Result<string, string>>;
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
  {
    against:
      '{"kind": "Base"}: where your layer started. {"kind": "Turn", "turn": n}: the workspace as turn n opened (main agent only). {"kind": "Snapshot", "name": s}: a snapshot you took, by the id `snapshot` returned or the label you gave it.',
    paths: 'Only files matching one of these patterns, relative to the working directory: `*` matches within one name, `**` any number of directories. All changed files when omitted.',
    format: 'Stat: one line per file with the lines added and removed. Patch: a unified diff.',
  },
);

/** How one changed file is treated. */
export type DiffChoice = 'Shown' | 'NotAsked' | 'Hidden' | 'Unreadable';

/** What one answer holds so far: the files shown within the bounds, and what was left out. */
interface Gathered {
  shown: string[];
  bytes: number;
  leftOut: string[];
  /** Binary files in a patch: named in the notes, so that the patch stays one `apply_patch` takes. */
  binary: string[];
  hidden: number;
  unreadable: number;
  files: number;
  added: number;
  removed: number;
}

function describeCounts(counts: LineCounts): string {
  return counts.kind === 'Binary' ? 'binary' : `+${counts.added} -${counts.removed}`;
}

/**
 * Builds one answer of `diff` from the changed files visited in order: each
 * file the choice shows is added whole while the bounds allow, and named with
 * its counts once they do not. Notes come first, as lines starting with "#", so
 * that a patch stays one `apply_patch` takes; for the same reason a binary
 * file of a patch is named there, never shown.
 */
export function diffAnswer(format: DiffFormat, bounds: DiffBounds, choose: (path: string) => DiffChoice): { readonly visit: (pair: FilePair) => void; readonly render: (since: string) => string } {
  const gathered: Gathered = { shown: [], bytes: 0, leftOut: [], binary: [], hidden: 0, unreadable: 0, files: 0, added: 0, removed: 0 };
  const visit = (pair: FilePair): void => {
    switch (choose(pair.path)) {
      case 'NotAsked':
        return;
      case 'Hidden':
        gathered.hidden++;
        return;
      case 'Unreadable':
        gathered.unreadable++;
        return;
      case 'Shown':
        break;
    }
    const diff = fileDiff(pair);
    gathered.files++;
    if (diff.counts.kind === 'Text') {
      gathered.added += diff.counts.added;
      gathered.removed += diff.counts.removed;
    }
    if (format === 'Patch' && diff.counts.kind === 'Binary') {
      gathered.binary.push(`#   ${pair.path} (${pair.change.toLowerCase()})`);
      return;
    }
    const text = format === 'Patch' ? diff.text : statLine(pair.path, diff.counts);
    const size = utf8Encode(text).length;
    if (gathered.shown.length < bounds.maxFiles && gathered.bytes + size <= bounds.maxBytes) {
      gathered.shown.push(text);
      gathered.bytes += size;
    } else {
      gathered.leftOut.push(`#   ${pair.path} (${pair.change.toLowerCase()}, ${describeCounts(diff.counts)})`);
    }
  };
  const render = (since: string): string => {
    const notes: string[] = [];
    const { files, added, removed } = gathered;
    notes.push(
      files === 0
        ? `# No changes to show in your layer since ${since}.`
        : `# Changes in your layer since ${since}: ${files} file${files === 1 ? '' : 's'}, ${added} line${added === 1 ? '' : 's'} added, ${removed} removed.`,
    );
    if (gathered.leftOut.length > 0) {
      notes.push(
        `# ${gathered.leftOut.length} of them left out, past this tool's bounds (diff.maxFiles ${bounds.maxFiles}, diff.maxBytes ${bounds.maxBytes}); narrow with paths, or ask for Stat:`,
        ...gathered.leftOut,
      );
    }
    if (gathered.binary.length > 0) notes.push(`# ${gathered.binary.length} binary file${gathered.binary.length === 1 ? '' : 's'}, named and not shown:`, ...gathered.binary);
    if (gathered.hidden > 0) notes.push(`# ${gathered.hidden} changed file${gathered.hidden === 1 ? ' is' : 's are'} hidden by project.protectedPaths and not shown.`);
    if (gathered.unreadable > 0) notes.push(`# ${gathered.unreadable} changed file${gathered.unreadable === 1 ? ' is' : 's are'} outside the paths your role may read and not shown.`);
    const body = gathered.shown.join('');
    const tail = format === 'Stat' && files > 0 ? statSummary(files, added, removed) : '';
    return `${notes.join('\n')}\n${body}${tail}`;
  };
  return { visit, render };
}

/** The patterns, each relative to the working directory; one under it may be given whole. */
function patternsOf(input: NonEmptyArray<string>, workingDirectory: WorkspacePath): Result<readonly string[], string> {
  const prefix = workingDirectory === '/' ? '/' : `${workingDirectory}/`;
  const out: string[] = [];
  for (const given of input) {
    const pattern = given.startsWith('/') ? (given.startsWith(prefix) ? given.slice(prefix.length) : undefined) : given;
    if (pattern === undefined) return err(`paths: "${given}" is not under the working directory ${workingDirectory}`);
    const problem = patternProblem(pattern);
    if (problem !== undefined) return err(`paths: "${given}" cannot be used: ${problem}`);
    out.push(pattern);
  }
  return ok(out);
}

function chooser(call: CallContext, patterns: Option<readonly string[]>, hidden: readonly string[]): (path: string) => DiffChoice {
  return (path) => {
    if (patterns.kind === 'Some' && !patterns.value.some((pattern) => matchesPattern(pattern, path))) return 'NotAsked';
    if (hidden.some((pattern) => matchesPattern(pattern, path))) return 'Hidden';
    // The same rule `read_file` is held to: what the role may not read, this does not show either.
    const full = WorkspacePath.resolve(call.parameters.workingDirectory, path);
    return full.ok && mayRead(call.parameters, full.value).ok ? 'Shown' : 'Unreadable';
  };
}

const DIFF_DESCRIPTION = [
  'Show what you changed in your own workspace: the files your layer changed since `against`, as a unified diff (format Patch) or one line per file with the lines added and removed (format Stat).',
  'Call it before you say a task is done, and before you hand back or merge work, to review every change you made and catch edits you did not mean; Stat first when you expect many files.',
  '`against`: Base is where your layer started: for the main agent, the files imported into the session (or the empty workspace when nothing was imported); for an agent that was spawned, its parent\'s files when it was started.',
  'Turn n is the workspace as turn n opened, for the main agent only, and only for a turn that has a snapshot (project.turnSnapshots); otherwise it is refused and the nearest turns that have one are named.',
  'Snapshot is a snapshot you took with `snapshot`, by the id it returned or the label you gave it.',
  'Each file of a patch is one apply_patch takes: reversed, it undoes your change. Binary files are named, not shown. Files hidden by project.protectedPaths are never shown.',
  'An answer holds at most the configured number of files and bytes; past that, files are listed by name with their counts, at the top. Reads only; changes nothing.',
].join(' ');

export const diffTool: AgentTool<DiffHost> = agentTool<DiffInput, DiffHost>(describe('diff', 'ReadOnly', DIFF_DESCRIPTION), inputCodec, async (input, host, call): Promise<ToolRunOutcome> => {
  if (input.against.kind === 'Turn' && (!Number.isSafeInteger(input.against.turn) || input.against.turn < 1)) return { kind: 'Failed', message: 'against.turn: expected a turn number, counted from 1' };
  let patterns: Option<readonly string[]> = { kind: 'None' };
  if (input.paths.kind === 'Some') {
    const parsed = patternsOf(input.paths.value, call.parameters.workingDirectory);
    if (!parsed.ok) return { kind: 'Failed', message: parsed.error };
    patterns = { kind: 'Some', value: parsed.value };
  }
  const answer = diffAnswer(input.format, host.diffSettings.bounds, chooser(call, patterns, host.diffSettings.hidden));
  const since = await host.ownChanges(call, input.against, answer.visit);
  if (!since.ok) return { kind: 'Failed', message: since.error };
  return { kind: 'Succeeded', content: textPayload(answer.render(since.value)) };
});
