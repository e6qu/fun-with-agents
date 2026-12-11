// The shell's parser and its expansion and built-ins, and the path and glob
// handling under them. A command line is written by a model, which may have
// read anything; a path or a glob comes from a tool call.
//
// Command lines are made from a grammar: a tree is written out as text, and
// the parser must read the text back to the same tree. Mutated and random text
// checks that anything else is a `ShellSyntaxError`.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LayerId, Millis, WorkspacePath } from '../../../packages/agent/core/src/index.ts';
import { ancestorsOf, beneath, childPath, comparePaths, matchGlob, parseGlob, parseShell, rebasePath, relativePath } from '../../../packages/sandbox/workspace-core/src/index.ts';
import type { Command, Glob, Pipeline, Redirect, Script, Word, WordPart } from '../../../packages/sandbox/workspace-core/src/index.ts';
import { WorkspaceFs } from '../../../packages/sandbox/workspace-host/src/index.ts';
import { openNodeBlockStore } from '../../../packages/sandbox/workspace-host/src/fs/node-store.ts';
import { runShell } from '../../../packages/sandbox/workspace-host/src/shell/shell.ts';
import { holds, same, textInput } from '../harness.ts';
import type { Target } from '../harness.ts';
import { mutateText, randomText } from '../mutate.ts';
import type { Random } from '../random.ts';

// --- a grammar of command lines ---------------------------------------------------------------

const BARE = 'abcdefgxyzABZ0123456789._-/=+,:%@*?[]~^';
const NAMES = ['x', 'HOME', 'PATH', 'a_1', '_', 'Y2'];
const COMMAND_NAMES = ['echo', 'printf', 'cat', 'pwd', 'cd', 'ls', 'mkdir', 'rm', 'rmdir', 'mv', 'cp', 'touch', 'tee', 'head', 'tail', 'wc', 'grep', 'find', 'sort', 'uniq', 'cut', 'tr', 'sed', 'test', '[', 'true', 'false', 'export', 'unset', 'env', 'basename', 'dirname', 'which', 'type', 'command', 'xargs', 'seq', 'exit', 'help', 'nope'];
const ARGUMENTS = ['-n', '-e', '-r', '-p', '-f', '-l', '-c', '-1', '--', '-name', '*.txt', 'a', 'b', 'dir', 'dir/a', '/', '..', '.', 's/a/b/g', '1', '3', '-type', 'f', '-d', ' ', '%s\\n', 'x y'];

function bareText(random: Random): string {
  let text = '';
  for (let i = random.size(3, 20); i > 0 || text === ''; i--) text += BARE.charAt(random.below(BARE.length));
  return text;
}

function literalText(random: Random): string {
  return random.weighted<() => string>([
    [3, () => random.pick(ARGUMENTS)],
    [2, () => randomText(random, random.size(3, 12))],
    [1, () => ''],
  ])();
}

function wordPart(random: Random, depth: number, quoted: boolean): WordPart {
  return random.weighted<() => WordPart>([
    [quoted ? 0 : 4, () => ({ kind: 'Bare', text: bareText(random) })],
    [4, () => ({ kind: 'Literal', text: literalText(random) })],
    [2, () => ({ kind: 'Variable', name: random.pick(NAMES), quoted })],
    [1, () => ({ kind: 'Status', quoted })],
    [depth > 0 ? 1 : 0, () => ({ kind: 'Substitution', script: script(random, depth - 1), quoted })],
  ])();
}

function word(random: Random, depth: number): Word {
  const parts: WordPart[] = [];
  for (let i = random.size(2, 6); i > 0; i--) parts.push(wordPart(random, depth, random.chance(0.3)));
  return { parts };
}

function commandWord(random: Random): Word {
  return random.chance(0.8) ? { parts: [{ kind: 'Bare', text: random.pick(COMMAND_NAMES) }] } : { parts: [{ kind: 'Literal', text: random.pick(COMMAND_NAMES) }] };
}

function redirect(random: Random, depth: number): Redirect {
  return random.weighted<() => Redirect>([
    [2, () => ({ kind: 'In', from: word(random, depth) })],
    [3, () => ({ kind: 'Out', stream: random.pick(['Stdout', 'Stderr'] as const), to: word(random, depth), mode: random.pick(['Truncate', 'Append'] as const) })],
    [1, () => ({ kind: 'ErrToOut' })],
    [1, () => ({ kind: 'OutToErr' })],
    [1, () => ({ kind: 'Text', text: { parts: [...word(random, depth).parts, { kind: 'Literal', text: '\n' }] } })],
  ])();
}

function command(random: Random, depth: number): Command {
  const assignments = Array.from({ length: random.weighted([[6, 0], [2, 1], [1, 2]]) }, () => ({ name: random.pick(NAMES), value: random.chance(0.2) ? { parts: [] } : word(random, depth) }));
  const words: Word[] = random.chance(0.9) ? [commandWord(random), ...Array.from({ length: random.size(2, 6) }, () => word(random, depth))] : [];
  const redirects = Array.from({ length: random.weighted([[5, 0], [3, 1], [1, 3]]) }, () => redirect(random, depth));
  if (words.length === 0 && assignments.length === 0 && redirects.length === 0) return { assignments, words: [commandWord(random)], redirects };
  return { assignments, words, redirects };
}

function pipeline(random: Random, depth: number): Pipeline {
  return { negated: random.chance(0.1), commands: Array.from({ length: random.weighted([[5, 1], [3, 2], [1, 4]]) }, () => command(random, depth)) };
}

function script(random: Random, depth: number): Script {
  const steps = Array.from({ length: random.weighted([[1, 0], [6, 1], [3, 2], [1, 5]]) }, (_, i) => ({
    connector: i === 0 ? ('Then' as const) : random.pick(['Then', 'And', 'Or'] as const),
    pipeline: pipeline(random, depth),
  }));
  return { steps };
}

// --- writing a tree out as text --------------------------------------------------------------

function singleQuoted(text: string): string {
  return text.includes("'") ? `"${text.replace(/[\\$`"]/g, (c) => `\\${c}`)}"` : `'${text}'`;
}

function printPart(part: WordPart): string {
  switch (part.kind) {
    case 'Bare':
      return part.text;
    case 'Literal':
      return singleQuoted(part.text);
    case 'Variable':
      return part.quoted ? `"\${${part.name}}"` : `\${${part.name}}`;
    case 'Status':
      return part.quoted ? '"$?"' : '$?';
    case 'Substitution':
      return part.quoted ? `"$(${printScript(part.script)})"` : `$(${printScript(part.script)})`;
  }
}

function printWord(word: Word): string {
  return word.parts.length === 0 ? "''" : word.parts.map(printPart).join('');
}

function printRedirect(redirect: Redirect): string {
  switch (redirect.kind) {
    case 'In':
      return `< ${printWord(redirect.from)}`;
    case 'Out':
      return `${redirect.stream === 'Stderr' ? '2' : ''}${redirect.mode === 'Append' ? '>>' : '>'} ${printWord(redirect.to)}`;
    case 'ErrToOut':
      return '2>&1';
    case 'OutToErr':
      return '>&2';
    case 'Text':
      return `<<< ${printWord({ parts: redirect.text.parts.slice(0, -1) })}`;
  }
}

function printCommand(command: Command): string {
  return [
    ...command.assignments.map((assignment) => `${assignment.name}=${assignment.value.parts.length === 0 ? '' : printWord(assignment.value)}`),
    ...command.words.map(printWord),
    ...command.redirects.map(printRedirect),
  ].join(' ');
}

function printScript(script: Script): string {
  return script.steps
    .map((step, i) => `${i === 0 ? '' : step.connector === 'And' ? ' && ' : step.connector === 'Or' ? ' || ' : '; '}${step.pipeline.negated ? '! ' : ''}${step.pipeline.commands.map(printCommand).join(' | ')}`)
    .join('');
}

/** A tree with the differences that the text cannot show taken out: empty literals, and neighbouring pieces of one kind joined. */
function normalWord(word: Word): Word {
  const parts: WordPart[] = [];
  for (const part of word.parts) {
    const normal: WordPart = part.kind === 'Substitution' ? { ...part, script: normalScript(part.script) } : part;
    if (normal.kind === 'Literal' && normal.text === '') continue;
    const last = parts[parts.length - 1];
    if (last !== undefined && last.kind === 'Literal' && normal.kind === 'Literal') parts[parts.length - 1] = { kind: 'Literal', text: last.text + normal.text };
    else if (last !== undefined && last.kind === 'Bare' && normal.kind === 'Bare') parts[parts.length - 1] = { kind: 'Bare', text: last.text + normal.text };
    else parts.push(normal);
  }
  return { parts };
}

function normalRedirect(redirect: Redirect): Redirect {
  switch (redirect.kind) {
    case 'In':
      return { kind: 'In', from: normalWord(redirect.from) };
    case 'Out':
      return { ...redirect, to: normalWord(redirect.to) };
    case 'Text':
      return { kind: 'Text', text: normalWord(redirect.text) };
    default:
      return redirect;
  }
}

function normalScript(script: Script): Script {
  return {
    steps: script.steps.map((step) => ({
      connector: step.connector,
      pipeline: {
        negated: step.pipeline.negated,
        commands: step.pipeline.commands.map((command) => ({
          assignments: command.assignments.map((assignment) => ({ name: assignment.name, value: normalWord(assignment.value) })),
          words: command.words.map(normalWord),
          redirects: command.redirects.map(normalRedirect),
        })),
      },
    })),
  };
}

/** Whether `script` can be written as text at all: a tree this grammar makes that the text would read otherwise. */
function writable(script: Script): boolean {
  for (const step of script.steps) {
    for (const command of step.pipeline.commands) {
      const first = command.words[0]?.parts[0];
      // A first word `NAME=...` is an assignment, and `!` or `{` alone means something else.
      if (command.words.length > 0 && first?.kind === 'Bare' && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(first.text) || /^[!{}#]/.test(first.text))) return false;
      for (const word of [...command.words, ...command.assignments.map((assignment) => assignment.value), ...command.redirects.flatMap((r) => (r.kind === 'In' ? [r.from] : r.kind === 'Out' ? [r.to] : r.kind === 'Text' ? [r.text] : []))]) {
        for (const [i, part] of word.parts.entries()) {
          if (part.kind === 'Bare' && part.text.startsWith('#') && i === 0) return false;
          if (part.kind === 'Substitution' && !writable(part.script)) return false;
        }
        // A bare word of digits just before a redirection would be read as its descriptor; one before `=`... is fine.
      }
    }
  }
  return true;
}

const SHELL_TOKENS = ['$(', ')', '${', '}', '$?', '"', "'", '\\', '|', '||', '&&', ';', '\n', '<', '>', '>>', '2>', '2>&1', '>&2', '<<', '<<-', '<<<', 'EOF', '\nEOF\n', '#', '!', '`', '(', '$((', '&', ';;', 'if', '{'];

function commandLine(random: Random): string {
  const tree = script(random, random.between(0, 3));
  const text = printScript(tree);
  return random.weighted<() => string>([
    [4, () => text],
    [4, () => mutateText(random, text, SHELL_TOKENS)],
    [1, () => `cat <<${random.pick(['EOF', "'EOF'", '-EOF'])}\n${randomText(random, random.size(5, 60))}\n${'$(echo x)\n'.repeat(random.below(3))}EOF\n${text}`],
    [1, () => `${'$('.repeat(random.size(10, 100_000))}echo${')'.repeat(random.size(10, 100_000))}`],
    [1, () => Array.from({ length: random.size(10, 20_000) }, () => 'cat <<E\nE').join('\n')],
    [1, () => `echo ${Array.from({ length: random.size(10, 20_000) }, () => '<<E').join(' ')}\n${'E\n'.repeat(random.size(10, 20_000))}`],
    [1, () => randomText(random, random.size(10, 200))],
  ])();
}

/** Any text parses to a script or a `ShellSyntaxError`; a script from the grammar parses back to itself. */
const shellParse: Target = {
  name: 'shell.parse',
  about: "the shell's command language",
  generate: (random) => {
    if (random.chance(0.4)) {
      const tree = script(random, random.between(0, 3));
      return writable(tree) ? `TREE\n${JSON.stringify(tree)}` : printScript(tree);
    }
    return commandLine(random);
  },
  check: (input) => {
    const text = textInput(input);
    if (text.startsWith('TREE\n')) {
      const tree = JSON.parse(text.slice(5)) as Script;
      const printed = printScript(tree);
      const parsed = parseShell(printed);
      holds(parsed.ok, () => `a command line from the grammar does not parse: ${printed.slice(0, 300)}: ${JSON.stringify(parsed.ok ? '' : parsed.error)}`);
      if (parsed.ok) holds(same(normalScript(parsed.value), normalScript(tree)), () => `a command line parsed to another tree: ${printed.slice(0, 300)}`);
      return;
    }
    parseShell(text);
  },
};

// --- running command lines ------------------------------------------------------------------------

let workspace: { readonly fs: WorkspaceFs; readonly root: LayerId; readonly directory: string } | undefined;

function shellWorkspace(): { readonly fs: WorkspaceFs; readonly root: LayerId } {
  if (workspace !== undefined) return workspace;
  const directory = mkdtempSync(join(tmpdir(), 'fwa-fuzz-shell-'));
  process.once('exit', () => rmSync(directory, { recursive: true, force: true }));
  let layers = 0;
  let clock = 1_800_000_000_000;
  const made = WorkspaceFs.create({
    store: openNodeBlockStore(join(directory, 'workspace.db')),
    now: () => {
      clock += 1;
      if (Millis.is(clock)) return clock;
      throw new Error('clock out of range');
    },
    newLayerId: () => {
      layers += 1;
      const id = `F${layers}`;
      if (LayerId.is(id)) return id;
      throw new Error('bad layer id');
    },
    pageCacheBytes: 4 * 1024 * 1024,
    maxFileBytes: 16 * 1024 * 1024,
    maxLayerDepth: 8,
    chunking: { minBytes: 16_384, averageBytes: 65_536, maxBytes: 262_144 },
  });
  workspace = { ...made, directory };
  runShell({ fs: made.fs.view(made.root), cwd: WorkspacePath.root, command: 'mkdir -p dir/sub && echo a > a && printf "b\\nc\\n" > dir/b && seq 1 50 > dir/sub/n', limits: { wallMs: 10_000, memoryBytes: 1 << 20, outputBytes: 1 << 20 }, now: () => Date.now(), tools: new Map() });
  return workspace;
}

/**
 * Any command line runs to an end the shell reports (an exit status, or a
 * limit), on a real workspace: expansion, globbing, redirection and every
 * built-in's reading of its arguments, never an exception.
 */
const shellRun: Target = {
  name: 'shell.run',
  about: 'command lines run: expansion, globs, redirections and the built-ins',
  generate: (random) => commandLine(random),
  check: (input) => {
    const { fs, root } = shellWorkspace();
    const started = Date.now();
    runShell({ fs: fs.view(root), cwd: WorkspacePath.root, command: textInput(input), limits: { wallMs: 2_000, memoryBytes: 1 << 20, outputBytes: 1 << 20 }, now: () => Date.now(), tools: new Map() });
    holds(Date.now() - started < 10_000, () => 'a command line ran far past its time limit');
  },
};

// --- paths and globs --------------------------------------------------------------------------------

const SEGMENTS = ['a', 'b', 'src', '.', '..', '', 'x'.repeat(255), 'x'.repeat(256), 'é', '\u0000', '😀', '\ud800', ' ', '.git', 'a b'];

function pathText(random: Random): string {
  const segments = Array.from({ length: random.size(3, 30) }, () => (random.chance(0.8) ? random.pick(SEGMENTS) : randomText(random, random.size(2, 10)).replace(/\//g, '')));
  if (random.chance(0.05)) return `/${'a/'.repeat(random.between(1000, 3000))}a`;
  return (random.chance(0.6) ? '/' : '') + segments.join('/') + (random.chance(0.1) ? '/' : '');
}

function validPath(random: Random): WorkspacePath {
  const resolved = WorkspacePath.resolve(WorkspacePath.root, pathText(random));
  return resolved.ok ? resolved.value : WorkspacePath.root;
}

/** Resolving is idempotent and stays inside the root; the path helpers agree with each other and never throw. */
const paths: Target = {
  name: 'paths',
  about: 'workspace paths: resolving, and the path helpers',
  generate: (random) => JSON.stringify([validPath(random), pathText(random), validPath(random), validPath(random), random.chance(0.5) ? pathText(random) : randomText(random, random.size(3, 20))]),
  check: (input) => {
    const parsed: unknown = JSON.parse(textInput(input));
    if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === 'string')) return;
    const [baseText = '/', relative = '', fromText = '/', toText = '/', a = ''] = parsed as string[];
    const base = WorkspacePath.parse(baseText);
    const from = WorkspacePath.parse(fromText);
    const to = WorkspacePath.parse(toText);
    if (!base.ok || !from.ok || !to.ok) return;
    const resolved = WorkspacePath.resolve(base.value, relative);
    if (resolved.ok) {
      const path = resolved.value;
      holds(WorkspacePath.is(path), () => `resolve gave a path that is not one: ${path}`);
      const again = WorkspacePath.resolve(base.value, path);
      holds(again.ok && again.value === path, () => `resolving ${path} again gave something else`);
      const dot = WorkspacePath.resolve(path, '.');
      holds(dot.ok && dot.value === path, () => `${path} resolved with "." is not itself`);
      const parent = WorkspacePath.parent(path);
      holds(path === '/' ? parent === '/' : childPath(parent, WorkspacePath.base(path)).kind === 'Some', () => `${path} is not a child of its parent`);
      for (const ancestor of ancestorsOf(path)) holds(WorkspacePath.within(path, ancestor) && ancestor !== path, () => `${ancestor} is not an ancestor of ${path}`);
      const under = beneath(from.value, path);
      holds((under.kind === 'Some') === WorkspacePath.within(path, from.value), () => `beneath and within disagree on ${path} and ${from.value}`);
      const rel = relativePath(from.value, path);
      if (rel.kind === 'Some') {
        const moved = rebasePath(path, from.value, to.value);
        if (moved.kind === 'Some') {
          const back = rebasePath(moved.value, to.value, from.value);
          holds(back.kind === 'Some' && back.value === path, () => `rebasing ${path} from ${from.value} to ${to.value} and back did not return it`);
        }
      }
    }
    const order = comparePaths(relative, a);
    holds(order === -comparePaths(a, relative), () => 'path order is not antisymmetric');
    if (wellFormed(relative) && wellFormed(a)) {
      const bytes = Math.sign(Buffer.compare(Buffer.from(relative), Buffer.from(a)));
      holds(order === bytes, () => `path order disagrees with UTF-8 byte order on ${JSON.stringify(relative)} and ${JSON.stringify(a)}`);
    }
  },
};

/** No lone surrogate, so the text has a UTF-8 encoding of its own. */
function wellFormed(text: string): boolean {
  // With the u flag a pair is one code point, so only a lone half matches.
  return !/[\uD800-\uDFFF]/u.test(text);
}

const GLOB_TOKENS = ['*', '**', '?', '[', ']', '[!', '[^', '-', '{', '}', ',', '\\', '/', 'a', 'b', '.', '..'];

function globPattern(random: Random): string {
  let out = '';
  for (let i = random.size(4, 40); i > 0; i--) out += random.weighted([[6, random.pick(GLOB_TOKENS)], [2, random.pick(['src', 'x', 'ts', 'é'])], [1, randomText(random, 2)]]);
  return random.weighted<() => string>([
    [6, () => out],
    [1, () => '{a,b}'.repeat(random.size(2, 20))],
    [1, () => '{a}'.repeat(random.size(100, 60_000))],
    [1, () => `${'{'.repeat(random.size(10, 30_000))}a${'}'.repeat(random.size(10, 30_000))}`],
    [1, () => `${'*a'.repeat(random.size(5, 2000))}b`],
    [1, () => `${'**/'.repeat(random.size(5, 2000))}a`],
  ])();
}

/** A matcher written again from the glob's description, over the parsed segments: `**` by search, a name by a regular expression. */
function referenceMatch(glob: Glob, relative: string): boolean {
  const names = relative === '' ? [] : relative.split('/');
  type ReferencePart = { readonly kind: string; readonly char?: string; readonly negated?: boolean; readonly ranges?: readonly { readonly from: number; readonly to: number }[] };
  const oneChar = (part: ReferencePart, char: string): boolean => {
    const code = char.codePointAt(0) ?? -1;
    if (part.kind === 'Char') return part.char === char;
    if (part.kind === 'AnyChar') return true;
    const inside = (part.ranges ?? []).some((range) => range.from <= code && code <= range.to);
    return part.negated === true ? !inside : inside;
  };
  // A name by dynamic programming over parts and characters, not a regular expression: `.*a.*a.*ab` backtracks for ever.
  const nameMatches = (parts: readonly ReferencePart[], name: string): boolean => {
    const chars = Array.from(name);
    let row = chars.map(() => false).concat([false]);
    row[0] = true;
    for (const part of parts) {
      const next = row.map(() => false);
      for (let c = 0; c <= chars.length; c++) {
        if (part.kind === 'AnyRun') next[c] = (row[c] ?? false) || (c > 0 && (next[c - 1] ?? false));
        else next[c] = c > 0 && (row[c - 1] ?? false) && oneChar(part, chars[c - 1] ?? '');
      }
      row = next;
    }
    return row[chars.length] ?? false;
  };
  return glob.alternatives.some((segments) => {
    const memo = new Map<string, boolean>();
    const go = (s: number, n: number): boolean => {
      const key = `${s},${n}`;
      const known = memo.get(key);
      if (known !== undefined) return known;
      const segment = segments[s];
      let result: boolean;
      if (segment === undefined) result = n === names.length;
      else if (segment.kind === 'AnyDepth') result = go(s + 1, n) || (n < names.length && go(s, n + 1));
      else if (n >= names.length) result = false;
      else {
        result = nameMatches(segment.parts, names[n] ?? '') && go(s + 1, n + 1);
      }
      memo.set(key, result);
      return result;
    };
    return go(0, 0);
  });
}

/** Any pattern parses to a glob or a `GlobError`, in bounded time; matching agrees with a matcher written from the description. */
const glob: Target = {
  name: 'glob',
  about: 'glob patterns and matching',
  generate: (random) => {
    const names = Array.from({ length: random.size(1, 6) }, () => random.weighted([[4, random.pick(['a', 'b', 'src', 'x.ts', 'é', '.', '-', ']'])], [1, randomText(random, random.size(1, 8)).replace(/\//g, '')], [1, 'a'.repeat(random.size(10, 3000))]]));
    return JSON.stringify([globPattern(random), names.join('/')]);
  },
  check: (input) => {
    const parsed: unknown = JSON.parse(textInput(input));
    if (!Array.isArray(parsed)) return;
    const [pattern, relative] = parsed as unknown[];
    if (typeof pattern !== 'string' || typeof relative !== 'string') return;
    const read = parseGlob(pattern);
    if (!read.ok) return;
    const ours = matchGlob(read.value, relative);
    let theirs: boolean;
    try {
      theirs = referenceMatch(read.value, relative);
    } catch {
      return;
    }
    holds(ours === theirs, () => `matchGlob says ${ours} for ${JSON.stringify(pattern).slice(0, 200)} on ${JSON.stringify(relative).slice(0, 200)}`);
  },
};

export const shellTargets: readonly Target[] = [shellParse, shellRun, paths, glob];
