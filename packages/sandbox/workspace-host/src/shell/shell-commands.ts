// The shell's built-in commands (T8). Each is a small, familiar subset of its
// POSIX namesake. An option a command does not have is an error saying so,
// never ignored (principle 1). Regular expressions are JavaScript's.

import { WorkspacePath, describeFsError, utf8Decode } from '@fwa/core';
import type { EntryInfo, FsError } from '@fwa/core';
import { childPath, matchGlob, parseGlob } from '@fwa/workspace-core';
import { BufferSink, ExitRequested, LimitHit, put } from './shell.ts';
import type { CommandContext, CommandRun, Shell, Sink } from './shell.ts';

// --- helpers -----------------------------------------------------------------------

function complain(context: CommandContext, message: string): void {
  put(context.err, `${context.name}: ${message}\n`);
}

interface Options {
  readonly flags: ReadonlySet<string>;
  readonly values: ReadonlyMap<string, string>;
  /** The values of the `repeatable` options, in the order given. */
  readonly lists: ReadonlyMap<string, readonly string[]>;
  readonly operands: readonly string[];
}

/**
 * Reads single-letter options. `flags` are the letters that stand alone and
 * `valued` those that take a value; of those, the `repeatable` ones may be given
 * more than once and keep every value. Options may come after operands; `--`
 * ends them. An unknown option, or a repeat of one that keeps only one value,
 * is an error.
 */
function options(context: CommandContext, flags: string, valued: string, repeatable: string): Options | undefined {
  const found = new Set<string>();
  const values = new Map<string, string>();
  const lists = new Map<string, string[]>();
  const operands: string[] = [];
  const args = context.args;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? '';
    if (arg === '--') {
      operands.push(...args.slice(i + 1));
      break;
    }
    if (!arg.startsWith('-') || arg === '-') {
      operands.push(arg);
      continue;
    }
    if (arg.startsWith('--')) {
      complain(context, `unknown option ${arg}`);
      return undefined;
    }
    for (let j = 1; j < arg.length; j++) {
      const letter = arg.charAt(j);
      if (flags.includes(letter)) {
        found.add(letter);
      } else if (valued.includes(letter)) {
        const attached = arg.slice(j + 1);
        const value = attached !== '' ? attached : args[++i];
        if (value === undefined) {
          complain(context, `option -${letter} needs a value`);
          return undefined;
        }
        if (repeatable.includes(letter)) {
          lists.set(letter, [...(lists.get(letter) ?? []), value]);
        } else if (values.has(letter)) {
          complain(context, `option -${letter} is given more than once`);
          return undefined;
        } else {
          values.set(letter, value);
        }
        break;
      } else {
        complain(context, `unknown option -${letter}`);
        return undefined;
      }
    }
  }
  return { flags: found, values, lists, operands };
}

/** True, having complained, when a command that takes at most `most` operands was given more: one is never silently dropped. */
function tooMany(context: CommandContext, operands: readonly string[], most: number): boolean {
  if (operands.length <= most) return false;
  complain(context, `extra operand ${operands[most] ?? ''}`);
  return true;
}

function count(context: CommandContext, text: string, what: string): number | undefined {
  if (!/^[0-9]+$/.test(text)) {
    complain(context, `${what}: not a whole number: ${text}`);
    return undefined;
  }
  return Number(text);
}

function pathOf(context: CommandContext, text: string): WorkspacePath | undefined {
  const path = context.shell.resolve(text);
  if (path === undefined) complain(context, `${text}: not a path in the workspace`);
  return path;
}

function fsProblem(context: CommandContext, error: FsError): number {
  complain(context, describeFsError(error));
  return 1;
}

const NEWLINE = 0x0a;

/** Cuts a stream of bytes into lines. A line longer than the memory limit ends the run. */
class LineReader {
  private carry: Uint8Array[] = [];
  private carried = 0;
  private stopped = false;
  private readonly each: (line: Uint8Array) => 'More' | 'Enough';
  private readonly cap: number;

  constructor(cap: number, each: (line: Uint8Array) => 'More' | 'Enough') {
    this.cap = cap;
    this.each = each;
  }

  feed(chunk: Uint8Array): 'More' | 'Enough' {
    let start = 0;
    while (!this.stopped) {
      const end = chunk.indexOf(NEWLINE, start);
      if (end < 0) break;
      this.emit(chunk.subarray(start, end));
      start = end + 1;
    }
    if (this.stopped) return 'Enough';
    if (start < chunk.length) {
      const rest = chunk.slice(start);
      if (this.carried + rest.length > this.cap) throw new LimitHit('Memory');
      this.carry.push(rest);
      this.carried += rest.length;
    }
    return 'More';
  }

  /** The last line, when the input did not end with a line break. */
  end(): void {
    if (!this.stopped && this.carried > 0) this.emit(new Uint8Array(0));
  }

  private emit(tail: Uint8Array): void {
    let line = tail;
    if (this.carried > 0) {
      line = new Uint8Array(this.carried + tail.length);
      let offset = 0;
      for (const piece of this.carry) {
        line.set(piece, offset);
        offset += piece.length;
      }
      line.set(tail, offset);
      this.carry = [];
      this.carried = 0;
    }
    if (this.each(line) === 'Enough') this.stopped = true;
  }
}

type Source = { readonly kind: 'Stdin' } | { readonly kind: 'File'; readonly name: string; readonly path: WorkspacePath };

/** The inputs a command reads: its file operands, or standard input when there are none or one is `-`. */
function sources(context: CommandContext, operands: readonly string[]): Source[] | undefined {
  if (operands.length === 0) return [{ kind: 'Stdin' }];
  const out: Source[] = [];
  for (const name of operands) {
    if (name === '-') {
      out.push({ kind: 'Stdin' });
      continue;
    }
    const path = pathOf(context, name);
    if (path === undefined) return undefined;
    out.push({ kind: 'File', name, path });
  }
  return out;
}

/** Feeds a source's bytes to `each`. Returns false, having complained, when the source could not be read. */
function readSource(context: CommandContext, source: Source, each: (chunk: Uint8Array) => 'More' | 'Enough'): boolean {
  if (source.kind === 'Stdin') {
    each(context.stdin);
    return true;
  }
  const info = context.shell.fs.stat(source.path);
  if (info.ok && info.value.kind === 'Directory') {
    complain(context, `${source.name}: is a directory`);
    return false;
  }
  const failed = context.shell.readChunks(source.path, each);
  if (failed !== undefined) {
    complain(context, describeFsError(failed));
    return false;
  }
  return true;
}

/** Feeds a source's lines, as text, to `each`. A line that is not UTF-8 stops the source with an error. */
function readLines(context: CommandContext, source: Source, each: (line: string) => 'More' | 'Enough'): boolean {
  let bad = false;
  let seen = 0;
  const reader = new LineReader(context.shell.limits.memoryBytes, (bytes) => {
    if ((++seen & 0xff) === 0) context.shell.tick();
    const decoded = utf8Decode(bytes);
    if (decoded.kind !== 'Text') {
      bad = true;
      return 'Enough';
    }
    return each(decoded.text);
  });
  const read = readSource(context, source, (chunk) => reader.feed(chunk));
  if (read && !bad) reader.end();
  if (bad) {
    complain(context, `${source.kind === 'File' ? source.name : 'standard input'}: not UTF-8 text`);
    return false;
  }
  return read;
}

/** Every line of every source, held in memory within the limit: for commands that must see all lines first. */
function allLines(context: CommandContext, operands: readonly string[]): string[] | undefined {
  const from = sources(context, operands);
  if (from === undefined) return undefined;
  const lines: string[] = [];
  let held = 0;
  for (const source of from) {
    const read = readLines(context, source, (line) => {
      held += line.length + 1;
      if (held > context.shell.limits.memoryBytes) throw new LimitHit('Memory');
      lines.push(line);
      return 'More';
    });
    if (!read) return undefined;
  }
  return lines;
}

function join(prefix: string, name: string): string {
  return prefix === '' ? name : prefix.endsWith('/') ? `${prefix}${name}` : `${prefix}/${name}`;
}

/** Visits a tree, parents before children. `spelled` is the path as the user wrote its start. */
function walk(shell: Shell, entry: EntryInfo, spelled: string, depth: number, visit: (entry: EntryInfo, spelled: string, depth: number) => 'Descend' | 'Skip'): void {
  shell.tick();
  if (visit(entry, spelled, depth) === 'Skip' || entry.kind !== 'Directory') return;
  const listed = shell.fs.list(entry.path);
  if (!listed.ok) return;
  for (const child of listed.value) walk(shell, child, join(spelled, WorkspacePath.base(child.path)), depth + 1, visit);
}

function regex(context: CommandContext, source: string, flags: string): RegExp | undefined {
  try {
    return new RegExp(source, flags);
  } catch (cause) {
    complain(context, `not a regular expression: ${cause instanceof Error ? cause.message : source}`);
    return undefined;
  }
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// --- output and files --------------------------------------------------------------

function unescape(text: string): string {
  return text.replace(/\\([ntr\\0abfv])/g, (_all, letter: string) => {
    switch (letter) {
      case 'n':
        return '\n';
      case 't':
        return '\t';
      case 'r':
        return '\r';
      case '0':
        return '\0';
      case 'a':
        return '\x07';
      case 'b':
        return '\b';
      case 'f':
        return '\f';
      case 'v':
        return '\v';
      default:
        return '\\';
    }
  });
}

const echo: CommandRun = (context) => {
  let args = context.args;
  let newline = true;
  let escapes = false;
  while (args[0] === '-n' || args[0] === '-e' || args[0] === '-ne' || args[0] === '-en') {
    if (args[0].includes('n')) newline = false;
    if (args[0].includes('e')) escapes = true;
    args = args.slice(1);
  }
  const text = args.join(' ');
  put(context.out, `${escapes ? unescape(text) : text}${newline ? '\n' : ''}`);
  return 0;
};

const printf: CommandRun = (context) => {
  const format = context.args[0];
  if (format === undefined) {
    complain(context, 'a format is needed');
    return 2;
  }
  const values = context.args.slice(1);
  let used = 0;
  let bad = false;
  const once = (): string =>
    unescape(format).replace(/%([sd%])/g, (_all, kind: string) => {
      if (kind === '%') return '%';
      const value = values[used++] ?? '';
      if (kind === 's') return value;
      if (!/^-?[0-9]+$/.test(value === '' ? '0' : value)) bad = true;
      return value === '' ? '0' : value;
    });
  let out = once();
  // As in POSIX, the format is used again while arguments remain.
  while (used < values.length && used > 0) {
    const before = used;
    out += once();
    if (used === before) break;
  }
  if (/%[^sd%]/.test(format)) {
    complain(context, 'only %s, %d and %% are supported');
    return 2;
  }
  put(context.out, out);
  if (bad) {
    complain(context, 'a %d argument is not a whole number');
    return 1;
  }
  return 0;
};

const cat: CommandRun = (context) => {
  const parsed = options(context, '', '', '');
  if (parsed === undefined) return 2;
  const from = sources(context, parsed.operands);
  if (from === undefined) return 1;
  let status = 0;
  for (const source of from) {
    const read = readSource(context, source, (chunk) => {
      context.out.write(chunk);
      return 'More';
    });
    if (!read) status = 1;
  }
  return status;
};

const pwd: CommandRun = (context) => {
  put(context.out, `${context.shell.cwd}\n`);
  return 0;
};

const cd: CommandRun = (context) => {
  if (tooMany(context, context.args, 1)) return 2;
  const target = context.args[0] ?? context.shell.env.get('HOME') ?? '/';
  const path = pathOf(context, target);
  if (path === undefined) return 1;
  const info = context.shell.fs.stat(path);
  if (!info.ok) return fsProblem(context, info.error);
  if (info.value.kind !== 'Directory') {
    complain(context, `${target}: not a directory`);
    return 1;
  }
  context.shell.cwd = path;
  context.shell.env.set('PWD', path);
  return 0;
};

const ls: CommandRun = (context) => {
  const parsed = options(context, 'al1d', '', '');
  if (parsed === undefined) return 2;
  const all = parsed.flags.has('a');
  const long = parsed.flags.has('l');
  const line = (entry: EntryInfo, name: string): string => (long ? `${entry.kind === 'Directory' ? 'd' : '-'} ${String(entry.size).padStart(10)} ${name}\n` : `${name}\n`);
  const operands = parsed.operands.length === 0 ? ['.'] : parsed.operands;
  let status = 0;
  let first = true;
  for (const name of operands) {
    const path = pathOf(context, name);
    if (path === undefined) {
      status = 1;
      continue;
    }
    const info = context.shell.fs.stat(path);
    if (!info.ok) {
      status = fsProblem(context, info.error);
      continue;
    }
    if (info.value.kind !== 'Directory' || parsed.flags.has('d')) {
      put(context.out, line(info.value, name));
      first = false;
      continue;
    }
    const listed = context.shell.fs.list(path);
    if (!listed.ok) {
      status = fsProblem(context, listed.error);
      continue;
    }
    if (operands.length > 1) put(context.out, `${first ? '' : '\n'}${name}:\n`);
    first = false;
    for (const entry of listed.value) {
      const base = WorkspacePath.base(entry.path);
      if (!all && base.startsWith('.')) continue;
      put(context.out, line(entry, base));
    }
  }
  return status;
};

const mkdir: CommandRun = (context) => {
  const parsed = options(context, 'p', '', '');
  if (parsed === undefined) return 2;
  if (parsed.operands.length === 0) {
    complain(context, 'a directory name is needed');
    return 2;
  }
  let status = 0;
  for (const name of parsed.operands) {
    const path = pathOf(context, name);
    if (path === undefined) {
      status = 1;
      continue;
    }
    const chain: WorkspacePath[] = [];
    if (parsed.flags.has('p')) {
      let at = path;
      while (at !== '/') {
        chain.unshift(at);
        at = WorkspacePath.parent(at);
      }
    } else {
      chain.push(path);
    }
    for (const directory of chain) {
      const existing = context.shell.fs.stat(directory);
      if (existing.ok && existing.value.kind === 'Directory' && parsed.flags.has('p')) continue;
      const made = context.shell.fs.makeDirectory(directory, 0o755);
      if (!made.ok) {
        status = fsProblem(context, made.error);
        break;
      }
    }
  }
  return status;
};

/** Removes a tree, children first. */
function removeTree(shell: Shell, path: WorkspacePath): FsError | undefined {
  shell.tick();
  const info = shell.fs.stat(path);
  if (!info.ok) return info.error;
  if (info.value.kind === 'Directory') {
    const listed = shell.fs.list(path);
    if (!listed.ok) return listed.error;
    for (const child of listed.value) {
      const failed = removeTree(shell, child.path);
      if (failed !== undefined) return failed;
    }
  }
  const removed = shell.fs.remove(path);
  return removed.ok ? undefined : removed.error;
}

const rm: CommandRun = (context) => {
  const parsed = options(context, 'rRf', '', '');
  if (parsed === undefined) return 2;
  const recursive = parsed.flags.has('r') || parsed.flags.has('R');
  const force = parsed.flags.has('f');
  if (parsed.operands.length === 0 && !force) {
    complain(context, 'a path is needed');
    return 2;
  }
  let status = 0;
  for (const name of parsed.operands) {
    const path = pathOf(context, name);
    if (path === undefined) {
      status = 1;
      continue;
    }
    if (path === '/') {
      complain(context, 'the workspace root cannot be removed');
      status = 1;
      continue;
    }
    const info = context.shell.fs.stat(path);
    if (!info.ok) {
      if (!(force && info.error.kind === 'NotFound')) status = fsProblem(context, info.error);
      continue;
    }
    if (info.value.kind === 'Directory' && !recursive) {
      complain(context, `${name}: is a directory (use -r)`);
      status = 1;
      continue;
    }
    const failed = removeTree(context.shell, path);
    if (failed !== undefined) status = fsProblem(context, failed);
  }
  return status;
};

const rmdir: CommandRun = (context) => {
  const parsed = options(context, '', '', '');
  if (parsed === undefined) return 2;
  if (parsed.operands.length === 0) {
    complain(context, 'a directory name is needed');
    return 2;
  }
  let status = 0;
  for (const name of parsed.operands) {
    const path = pathOf(context, name);
    if (path === undefined) {
      status = 1;
      continue;
    }
    const info = context.shell.fs.stat(path);
    if (info.ok && info.value.kind !== 'Directory') {
      complain(context, `${name}: not a directory`);
      status = 1;
      continue;
    }
    const removed = context.shell.fs.remove(path);
    if (!removed.ok) status = fsProblem(context, removed.error);
  }
  return status;
};

/** Where `source` lands when moved or copied to `target`: inside it when it is a directory. */
function landing(shell: Shell, source: WorkspacePath, target: WorkspacePath): WorkspacePath | undefined {
  const info = shell.fs.stat(target);
  if (info.ok && info.value.kind === 'Directory') {
    const inside = childPath(target, WorkspacePath.base(source));
    return inside.kind === 'Some' ? inside.value : undefined;
  }
  return target;
}

function copyFile(shell: Shell, from: WorkspacePath, to: WorkspacePath): FsError | undefined {
  if (from === to) return undefined;
  const existing = shell.fs.stat(to);
  if (existing.ok) {
    const cut = shell.fs.truncate(to, 0);
    if (!cut.ok) return cut.error;
  } else {
    const made = shell.fs.create(to, 0o644);
    if (!made.ok) return made.error;
  }
  let offset = 0;
  let failed: FsError | undefined;
  const read = shell.readChunks(from, (chunk) => {
    const written = shell.fs.write(to, offset, chunk);
    if (!written.ok) {
      failed = written.error;
      return 'Enough';
    }
    offset += chunk.length;
    return 'More';
  });
  return read ?? failed;
}

function copyTree(shell: Shell, from: WorkspacePath, to: WorkspacePath): FsError | undefined {
  shell.tick();
  const info = shell.fs.stat(from);
  if (!info.ok) return info.error;
  if (info.value.kind !== 'Directory') return copyFile(shell, from, to);
  if (WorkspacePath.within(to, from)) return { kind: 'InvalidRange', detail: `cannot copy ${from} into itself` };
  const existing = shell.fs.stat(to);
  if (!existing.ok) {
    const made = shell.fs.makeDirectory(to, 0o755);
    if (!made.ok) return made.error;
  }
  const listed = shell.fs.list(from);
  if (!listed.ok) return listed.error;
  for (const child of listed.value) {
    const target = childPath(to, WorkspacePath.base(child.path));
    if (target.kind === 'None') return { kind: 'InvalidRange', detail: `path too long beneath ${to}` };
    const failed = copyTree(shell, child.path, target.value);
    if (failed !== undefined) return failed;
  }
  return undefined;
}

function transfer(context: CommandContext, flags: string, act: (from: WorkspacePath, to: WorkspacePath, parsed: Options, name: string) => FsError | string | undefined): number {
  const parsed = options(context, flags, '', '');
  if (parsed === undefined) return 2;
  const targetName = parsed.operands[parsed.operands.length - 1];
  const names = parsed.operands.slice(0, -1);
  if (targetName === undefined || names.length === 0) {
    complain(context, 'a source and a destination are needed');
    return 2;
  }
  const target = pathOf(context, targetName);
  if (target === undefined) return 1;
  if (names.length > 1) {
    const info = context.shell.fs.stat(target);
    if (!info.ok || info.value.kind !== 'Directory') {
      complain(context, `${targetName}: not a directory`);
      return 1;
    }
  }
  let status = 0;
  for (const name of names) {
    const from = pathOf(context, name);
    if (from === undefined) {
      status = 1;
      continue;
    }
    const to = landing(context.shell, from, target);
    if (to === undefined) {
      complain(context, `${targetName}: path too long`);
      status = 1;
      continue;
    }
    const failed = act(from, to, parsed, name);
    if (failed !== undefined) {
      complain(context, typeof failed === 'string' ? failed : describeFsError(failed));
      status = 1;
    }
  }
  return status;
}

const mv: CommandRun = (context) =>
  transfer(context, 'f', (from, to) => {
    const moved = context.shell.fs.rename(from, to);
    return moved.ok ? undefined : moved.error;
  });

const cp: CommandRun = (context) =>
  transfer(context, 'rRf', (from, to, parsed, name) => {
    const info = context.shell.fs.stat(from);
    if (!info.ok) return info.error;
    if (info.value.kind === 'Directory' && !(parsed.flags.has('r') || parsed.flags.has('R'))) return `${name}: is a directory (use -r)`;
    return copyTree(context.shell, from, to);
  });

const touch: CommandRun = (context) => {
  const parsed = options(context, '', '', '');
  if (parsed === undefined) return 2;
  if (parsed.operands.length === 0) {
    complain(context, 'a file name is needed');
    return 2;
  }
  let status = 0;
  for (const name of parsed.operands) {
    const path = pathOf(context, name);
    if (path === undefined) {
      status = 1;
      continue;
    }
    if (context.shell.fs.stat(path).ok) continue;
    const made = context.shell.fs.create(path, 0o644);
    if (!made.ok) status = fsProblem(context, made.error);
  }
  return status;
};

const tee: CommandRun = (context) => {
  const parsed = options(context, 'a', '', '');
  if (parsed === undefined) return 2;
  const sinks: Sink[] = [context.out];
  for (const name of parsed.operands) {
    const sink = context.shell.fileSink(name, parsed.flags.has('a') ? 'Append' : 'Truncate');
    if (!sink.ok) {
      complain(context, sink.problem);
      return 1;
    }
    sinks.push(sink.sink);
  }
  for (const sink of sinks) sink.write(context.stdin);
  return 0;
};

// --- text --------------------------------------------------------------------------

/** `-n 5` and the old spelling `-5`. */
function lineCount(context: CommandContext): { readonly n: number; readonly operands: readonly string[] } | undefined {
  const args = [...context.args];
  let n = 10;
  const short = args.findIndex((arg) => /^-[0-9]+$/.test(arg));
  if (short >= 0) {
    n = Number((args[short] ?? '-10').slice(1));
    args.splice(short, 1);
  }
  const parsed = options({ ...context, args }, '', 'n', '');
  if (parsed === undefined) return undefined;
  const given = parsed.values.get('n');
  if (given !== undefined) {
    const value = count(context, given, '-n');
    if (value === undefined) return undefined;
    n = value;
  }
  return { n, operands: parsed.operands };
}

const head: CommandRun = (context) => {
  const parsed = lineCount(context);
  if (parsed === undefined) return 2;
  const from = sources(context, parsed.operands);
  if (from === undefined) return 1;
  let status = 0;
  from.forEach((source, index) => {
    if (from.length > 1) put(context.out, `${index > 0 ? '\n' : ''}==> ${source.kind === 'File' ? source.name : 'standard input'} <==\n`);
    let left = parsed.n;
    if (left === 0) return;
    const read = readLines(context, source, (line) => {
      put(context.out, `${line}\n`);
      left -= 1;
      return left > 0 ? 'More' : 'Enough';
    });
    if (!read) status = 1;
  });
  return status;
};

const tail: CommandRun = (context) => {
  const parsed = lineCount(context);
  if (parsed === undefined) return 2;
  const from = sources(context, parsed.operands);
  if (from === undefined) return 1;
  let status = 0;
  from.forEach((source, index) => {
    if (from.length > 1) put(context.out, `${index > 0 ? '\n' : ''}==> ${source.kind === 'File' ? source.name : 'standard input'} <==\n`);
    // The lines kept are held in memory, so they count against the memory limit, as `sort` and `sed` count theirs.
    const kept: string[] = [];
    let held = 0;
    const read = readLines(context, source, (line) => {
      kept.push(line);
      held += line.length + 1;
      if (kept.length > parsed.n) held -= (kept.shift() ?? '').length + 1;
      if (held > context.shell.limits.memoryBytes) throw new LimitHit('Memory');
      return 'More';
    });
    if (!read) status = 1;
    for (const line of kept) put(context.out, `${line}\n`);
  });
  return status;
};

const wc: CommandRun = (context) => {
  const parsed = options(context, 'lwc', '', '');
  if (parsed === undefined) return 2;
  const from = sources(context, parsed.operands);
  if (from === undefined) return 1;
  const want = parsed.flags.size === 0 ? ['l', 'w', 'c'] : ['l', 'w', 'c'].filter((letter) => parsed.flags.has(letter));
  const totals = { l: 0, w: 0, c: 0 };
  let status = 0;
  const report = (counts: { l: number; w: number; c: number }, name: string): void => {
    const numbers = want.map((letter) => String(letter === 'l' ? counts.l : letter === 'w' ? counts.w : counts.c));
    put(context.out, `${want.length === 1 ? (numbers[0] ?? '') : numbers.map((text) => text.padStart(7)).join(' ')}${name === '' ? '' : ` ${name}`}\n`);
  };
  for (const source of from) {
    const counts = { l: 0, w: 0, c: 0 };
    let inWord = false;
    const read = readSource(context, source, (chunk) => {
      counts.c += chunk.length;
      for (const byte of chunk) {
        if (byte === NEWLINE) counts.l += 1;
        const space = byte === 0x20 || (byte >= 0x09 && byte <= 0x0d);
        if (!space && !inWord) counts.w += 1;
        inWord = !space;
      }
      return 'More';
    });
    if (!read) {
      status = 1;
      continue;
    }
    totals.l += counts.l;
    totals.w += counts.w;
    totals.c += counts.c;
    report(counts, source.kind === 'File' ? source.name : '');
  }
  if (from.length > 1) report(totals, 'total');
  return status;
};

const grep: CommandRun = (context) => {
  const parsed = options(context, 'ivnrRlcqEFhHwx', 'e', 'e');
  if (parsed === undefined) return 2;
  const operands = [...parsed.operands];
  const first = parsed.lists.has('e') ? undefined : operands.shift();
  const patterns = parsed.lists.get('e') ?? (first === undefined ? [] : [first]);
  if (patterns.length === 0) {
    complain(context, 'a pattern is needed');
    return 2;
  }
  // Each pattern is its own expression, so a back-reference in one is not renumbered by another.
  const matchers: RegExp[] = [];
  for (const pattern of patterns) {
    let source = parsed.flags.has('F') ? escapeRegex(pattern) : pattern;
    if (parsed.flags.has('w')) source = `\\b(?:${source})\\b`;
    if (parsed.flags.has('x')) source = `^(?:${source})$`;
    const compiled = regex(context, source, parsed.flags.has('i') ? 'i' : '');
    if (compiled === undefined) return 2;
    matchers.push(compiled);
  }
  const matcher = { test: (line: string): boolean => matchers.some((each) => each.test(line)) };
  const recursive = parsed.flags.has('r') || parsed.flags.has('R');
  const invert = parsed.flags.has('v');
  const quiet = parsed.flags.has('q');

  const files: Source[] = [];
  let status = 1;
  let failed = false;
  if (operands.length === 0 && !recursive) {
    files.push({ kind: 'Stdin' });
  } else {
    for (const name of operands.length === 0 ? ['.'] : operands) {
      if (name === '-') {
        files.push({ kind: 'Stdin' });
        continue;
      }
      const path = pathOf(context, name);
      if (path === undefined) {
        failed = true;
        continue;
      }
      const info = context.shell.fs.stat(path);
      if (!info.ok) {
        complain(context, describeFsError(info.error));
        failed = true;
        continue;
      }
      if (info.value.kind !== 'Directory') {
        files.push({ kind: 'File', name, path });
      } else if (!recursive) {
        complain(context, `${name}: is a directory (use -r)`);
        failed = true;
      } else {
        walk(context.shell, info.value, name === '.' ? '' : name, 0, (entry, spelled) => {
          if (entry.kind === 'File') files.push({ kind: 'File', name: spelled, path: entry.path });
          return 'Descend';
        });
      }
    }
  }
  const named = parsed.flags.has('H') || (!parsed.flags.has('h') && (files.length > 1 || recursive));

  for (const file of files) {
    const label = file.kind === 'File' ? file.name : '(standard input)';
    let number = 0;
    let hits = 0;
    const read = readLines(context, file, (line) => {
      number += 1;
      if (matcher.test(line) === invert) return 'More';
      hits += 1;
      if (quiet || parsed.flags.has('l')) return 'Enough';
      if (!parsed.flags.has('c')) put(context.out, `${named ? `${label}:` : ''}${parsed.flags.has('n') ? `${number}:` : ''}${line}\n`);
      return 'More';
    });
    if (!read) failed = true;
    if (hits > 0) status = 0;
    if (quiet && hits > 0) return 0;
    if (parsed.flags.has('l')) {
      if (hits > 0) put(context.out, `${label}\n`);
    } else if (parsed.flags.has('c')) {
      put(context.out, `${named ? `${label}:` : ''}${hits}\n`);
    }
  }
  return failed ? 2 : status;
};

const find: CommandRun = (context) => {
  const starts: string[] = [];
  let i = 0;
  while (i < context.args.length && !(context.args[i] ?? '').startsWith('-')) starts.push(context.args[i++] ?? '');
  const tests: ((entry: EntryInfo, spelled: string) => boolean)[] = [];
  let maxDepth = Number.POSITIVE_INFINITY;
  for (; i < context.args.length; i++) {
    const test = context.args[i] ?? '';
    const value = context.args[i + 1];
    if (test === '-print') continue;
    if (value === undefined) {
      complain(context, `${test} needs a value`);
      return 2;
    }
    i += 1;
    if (test === '-path') {
      // `-path` matches the whole path as `find` spells it, `./` and all, and its `*` crosses
      // directories: it is not a workspace glob, so it has its own matcher, which knows `*` and `?` only.
      if (/[[\]\\]/.test(value)) {
        complain(context, `${value}: -path knows only * and ?`);
        return 2;
      }
      const pattern = regex(context, `^${value.split('*').map(escapeRegex).join('.*').replace(/\\\?/g, '.')}$`, '');
      if (pattern === undefined) return 2;
      tests.push((_entry, spelled) => pattern.test(spelled));
    } else if (test === '-name' || test === '-iname') {
      const glob = parseGlob(test === '-iname' ? value.toLowerCase() : value);
      if (!glob.ok) {
        complain(context, `${value}: ${glob.error.detail}`);
        return 2;
      }
      tests.push((entry) => {
        const base = WorkspacePath.base(entry.path);
        return matchGlob(glob.value, test === '-iname' ? base.toLowerCase() : base);
      });
    } else if (test === '-type') {
      if (value !== 'f' && value !== 'd') {
        complain(context, `-type takes f or d, not ${value}`);
        return 2;
      }
      tests.push((entry) => (entry.kind === 'Directory') === (value === 'd'));
    } else if (test === '-maxdepth') {
      const depth = count(context, value, '-maxdepth');
      if (depth === undefined) return 2;
      maxDepth = depth;
    } else {
      complain(context, `unknown test ${test}; there are -name, -iname, -path, -type and -maxdepth`);
      return 2;
    }
  }
  let status = 0;
  for (const start of starts.length === 0 ? ['.'] : starts) {
    const path = pathOf(context, start);
    if (path === undefined) {
      status = 1;
      continue;
    }
    const info = context.shell.fs.stat(path);
    if (!info.ok) {
      status = fsProblem(context, info.error);
      continue;
    }
    walk(context.shell, info.value, start, 0, (entry, spelled, depth) => {
      if (tests.every((test) => test(entry, spelled))) put(context.out, `${spelled}\n`);
      return depth < maxDepth ? 'Descend' : 'Skip';
    });
  }
  return status;
};

const sort: CommandRun = (context) => {
  const parsed = options(context, 'rnu', '', '');
  if (parsed === undefined) return 2;
  const lines = allLines(context, parsed.operands);
  if (lines === undefined) return 1;
  const numeric = parsed.flags.has('n');
  const number = (line: string): number => {
    const value = Number.parseFloat(line);
    return Number.isNaN(value) ? 0 : value;
  };
  lines.sort((a, b) => (numeric ? number(a) - number(b) || (a < b ? -1 : a > b ? 1 : 0) : a < b ? -1 : a > b ? 1 : 0));
  if (parsed.flags.has('r')) lines.reverse();
  let previous: string | undefined;
  for (const line of lines) {
    if (parsed.flags.has('u') && line === previous) continue;
    put(context.out, `${line}\n`);
    previous = line;
  }
  return 0;
};

const uniq: CommandRun = (context) => {
  const parsed = options(context, 'cd', '', '');
  if (parsed === undefined) return 2;
  if (tooMany(context, parsed.operands, 2)) return 2;
  const from = sources(context, parsed.operands.slice(0, 1));
  if (from === undefined) return 1;
  // `uniq in out` writes to `out`, as in POSIX.
  let out = context.out;
  const target = parsed.operands[1];
  if (target !== undefined && target !== '-') {
    const input = from[0];
    if (input !== undefined && input.kind === 'File') {
      // The input is checked first, so a missing one leaves the output untouched.
      const info = context.shell.fs.stat(input.path);
      if (!info.ok) return fsProblem(context, info.error);
      // Writing to the input would empty it before it is read.
      if (context.shell.resolve(target) === input.path) {
        complain(context, `${target}: the output is the input`);
        return 2;
      }
    }
    const opened = context.shell.fileSink(target, 'Truncate');
    if (!opened.ok) {
      complain(context, opened.problem);
      return 1;
    }
    out = opened.sink;
  }
  let previous: string | undefined;
  let run = 0;
  const flush = (): void => {
    if (previous === undefined) return;
    if (parsed.flags.has('d') && run < 2) return;
    put(out,`${parsed.flags.has('c') ? `${String(run).padStart(7)} ` : ''}${previous}\n`);
  };
  let status = 0;
  for (const source of from) {
    const read = readLines(context, source, (line) => {
      if (line === previous) {
        run += 1;
      } else {
        flush();
        previous = line;
        run = 1;
      }
      return 'More';
    });
    if (!read) status = 1;
  }
  flush();
  return status;
};

/** A list such as `1,3-5,7-`: the positions it selects, counted from one. */
function selection(context: CommandContext, list: string): ((position: number) => boolean) | undefined {
  const ranges: { from: number; to: number }[] = [];
  for (const item of list.split(',')) {
    const match = /^([0-9]*)(-?)([0-9]*)$/.exec(item);
    if (match === null || (match[1] === '' && match[3] === '')) {
      complain(context, `not a list of positions: ${list}`);
      return undefined;
    }
    const from = match[1] === '' ? 1 : Number(match[1]);
    const to = match[2] === '' ? from : match[3] === '' ? Number.POSITIVE_INFINITY : Number(match[3]);
    ranges.push({ from, to });
  }
  return (position) => ranges.some((range) => position >= range.from && position <= range.to);
}

const cut: CommandRun = (context) => {
  const parsed = options(context, '', 'dfc', '');
  if (parsed === undefined) return 2;
  const fieldList = parsed.values.get('f');
  const charList = parsed.values.get('c');
  if ((fieldList === undefined) === (charList === undefined)) {
    complain(context, 'give exactly one of -f and -c');
    return 2;
  }
  const selects = selection(context, fieldList ?? charList ?? '');
  if (selects === undefined) return 2;
  const delimiter = parsed.values.get('d') ?? '\t';
  const from = sources(context, parsed.operands);
  if (from === undefined) return 1;
  let status = 0;
  for (const source of from) {
    const read = readLines(context, source, (line) => {
      if (charList !== undefined) {
        put(context.out, `${Array.from(line).filter((_char, index) => selects(index + 1)).join('')}\n`);
      } else if (!line.includes(delimiter)) {
        put(context.out, `${line}\n`);
      } else {
        put(context.out, `${line.split(delimiter).filter((_field, index) => selects(index + 1)).join(delimiter)}\n`);
      }
      return 'More';
    });
    if (!read) status = 1;
  }
  return status;
};

const CLASSES: { readonly [name: string]: string } = {
  upper: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ',
  lower: 'abcdefghijklmnopqrstuvwxyz',
  digit: '0123456789',
  space: ' \t\n\r\f\v',
  alpha: 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz',
  alnum: 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789',
};

/** The characters a `tr` set names, in order. */
function characterSet(context: CommandContext, text: string): string[] | undefined {
  let expanded = unescape(text);
  let unknown: string | undefined;
  expanded = expanded.replace(/\[:([a-z]+):\]/g, (_all, name: string) => {
    const members = CLASSES[name];
    if (members === undefined) unknown = name;
    return members ?? '';
  });
  if (unknown !== undefined) {
    complain(context, `unknown character class [:${unknown}:]`);
    return undefined;
  }
  const chars = Array.from(expanded);
  const out: string[] = [];
  for (let i = 0; i < chars.length; i++) {
    const from = chars[i] ?? '';
    const to = chars[i + 2];
    if (chars[i + 1] === '-' && to !== undefined) {
      const first = from.codePointAt(0) ?? 0;
      const last = to.codePointAt(0) ?? 0;
      for (let code = first; code <= last; code++) out.push(String.fromCodePoint(code));
      i += 2;
    } else {
      out.push(from);
    }
  }
  return out;
}

const tr: CommandRun = (context) => {
  const parsed = options(context, 'ds', '', '');
  if (parsed === undefined) return 2;
  if (tooMany(context, parsed.operands, 2)) return 2;
  const first = parsed.operands[0];
  const second = parsed.operands[1];
  if (first === undefined || (second === undefined) !== parsed.flags.has('d') || parsed.flags.has('s')) {
    complain(context, 'usage: tr SET1 SET2, or tr -d SET1');
    return 2;
  }
  const from = characterSet(context, first);
  const to = second === undefined ? [] : characterSet(context, second);
  if (from === undefined || to === undefined) return 2;
  const decoded = utf8Decode(context.stdin);
  if (decoded.kind !== 'Text') {
    complain(context, 'standard input: not UTF-8 text');
    return 1;
  }
  const map = new Map<string, string>();
  from.forEach((char, index) => map.set(char, parsed.flags.has('d') ? '' : (to[Math.min(index, to.length - 1)] ?? '')));
  put(
    context.out,
    Array.from(decoded.text)
      .map((char) => map.get(char) ?? char)
      .join(''),
  );
  return 0;
};

interface SedAddress {
  readonly matches: (line: string, number: number, last: boolean) => boolean;
}

type SedAction =
  | { readonly kind: 'Substitute'; readonly pattern: RegExp; readonly replacement: string; readonly print: boolean }
  | { readonly kind: 'Print' }
  | { readonly kind: 'Delete' }
  | { readonly kind: 'Quit' };

interface SedCommand {
  readonly from: SedAddress | undefined;
  readonly to: SedAddress | undefined;
  readonly action: SedAction;
}

/** Basic regular expressions write groups and alternation with backslashes; this turns one into the extended form. */
function basicToExtended(source: string): string {
  let out = '';
  for (let i = 0; i < source.length; i++) {
    const c = source.charAt(i);
    if (c === '\\') {
      const next = source.charAt(i + 1);
      out += '(){}|+?'.includes(next) ? next : `\\${next}`;
      i += 1;
    } else if ('(){}|+?'.includes(c)) {
      out += `\\${c}`;
    } else {
      out += c;
    }
  }
  return out;
}

function parseSed(context: CommandContext, script: string, extended: boolean): SedCommand[] | undefined {
  const commands: SedCommand[] = [];
  let at = 0;
  const fail = (detail: string): undefined => {
    complain(context, `${detail} (at character ${at} of the script); there are the commands s, p, d and q with line-number, $ and /regex/ addresses`);
    return undefined;
  };
  /** Reads text up to an unescaped `delimiter`, leaving the cursor after it. */
  const delimited = (delimiter: string): string | undefined => {
    let text = '';
    for (;;) {
      const c = script.charAt(at);
      if (c === '') return undefined;
      at += 1;
      if (c === delimiter) return text;
      if (c === '\\') {
        // An escape is two characters, so the backslash of `\\` does not escape what follows it.
        const escaped = script.charAt(at);
        text += escaped === delimiter ? delimiter : `${c}${escaped}`;
        at += 1;
      } else {
        text += c;
      }
    }
  };
  const address = (): SedAddress | undefined | 'Bad' => {
    const c = script.charAt(at);
    if (c === '$') {
      at += 1;
      return { matches: (_line, _number, last) => last };
    }
    if (c === '/') {
      at += 1;
      const source = delimited('/');
      if (source === undefined) return 'Bad';
      const pattern = regex(context, extended ? source : basicToExtended(source), '');
      if (pattern === undefined) return 'Bad';
      return { matches: (line) => pattern.test(line) };
    }
    const digits = /^[0-9]+/.exec(script.slice(at));
    if (digits === null) return undefined;
    at += digits[0].length;
    const wanted = Number(digits[0]);
    return { matches: (_line, number) => number === wanted };
  };
  for (;;) {
    while (/[\s;]/.test(script.charAt(at)) && at < script.length) at += 1;
    if (at >= script.length) return commands;
    const from = address();
    if (from === 'Bad') return fail('bad address');
    let to: SedAddress | undefined;
    if (from !== undefined && script.charAt(at) === ',') {
      at += 1;
      const second = address();
      if (second === 'Bad' || second === undefined) return fail('bad second address');
      to = second;
    }
    const letter = script.charAt(at);
    at += 1;
    if (letter === 'p') commands.push({ from, to, action: { kind: 'Print' } });
    else if (letter === 'd') commands.push({ from, to, action: { kind: 'Delete' } });
    else if (letter === 'q') commands.push({ from, to, action: { kind: 'Quit' } });
    else if (letter === 's') {
      const delimiter = script.charAt(at);
      at += 1;
      const source = delimited(delimiter);
      const replacement = source === undefined ? undefined : delimited(delimiter);
      if (delimiter === '' || source === undefined || replacement === undefined) return fail('unfinished s command');
      const flags = /^[gip]*/.exec(script.slice(at));
      const letters = flags === null ? '' : flags[0];
      at += letters.length;
      const pattern = regex(context, extended ? source : basicToExtended(source), `${letters.includes('g') ? 'g' : ''}${letters.includes('i') ? 'i' : ''}`);
      if (pattern === undefined) return undefined;
      // `&` is the whole match and `\1` a group; a literal `$` must not be read as JavaScript's replacement syntax.
      const translated = replacement
        .replace(/\$/g, '$$$$')
        .replace(/\\([0-9&n\\])|&/g, (all, escaped: string | undefined) => (all === '&' ? '$&' : escaped === 'n' ? '\n' : escaped === '&' ? '&' : escaped === '\\' ? '\\' : `$${escaped ?? ''}`));
      commands.push({ from, to, action: { kind: 'Substitute', pattern, replacement: translated, print: letters.includes('p') } });
    } else {
      return fail(`unknown command ${letter === '' ? '(none)' : letter}`);
    }
  }
}

const sed: CommandRun = (context) => {
  const parsed = options(context, 'niEr', 'e', 'e');
  if (parsed === undefined) return 2;
  const operands = [...parsed.operands];
  // Several `-e` scripts run as one, a line each, as in POSIX sed.
  const scripts = parsed.lists.get('e');
  const script = scripts === undefined ? operands.shift() : scripts.join('\n');
  if (script === undefined) {
    complain(context, 'a script is needed');
    return 2;
  }
  const commands = parseSed(context, script, parsed.flags.has('E') || parsed.flags.has('r'));
  if (commands === undefined) return 2;
  const quietly = parsed.flags.has('n');
  const inPlace = parsed.flags.has('i');
  if (inPlace && operands.length === 0) {
    complain(context, '-i needs a file');
    return 2;
  }

  const filter = (lines: readonly string[], out: Sink): void => {
    const active = commands.map(() => false);
    for (let index = 0; index < lines.length; index++) {
      if ((index & 0xff) === 0) context.shell.tick();
      let line = lines[index] ?? '';
      const last = index === lines.length - 1;
      let deleted = false;
      let quit = false;
      commands.forEach((command, slot) => {
        // `d` ends the cycle, and `q` ends it once the line is printed: no later command sees the line.
        if (deleted || quit) return;
        let selected: boolean;
        if (command.from === undefined) selected = true;
        else if (command.to === undefined) selected = command.from.matches(line, index + 1, last);
        else if (active[slot] === true) {
          selected = true;
          if (command.to.matches(line, index + 1, last)) active[slot] = false;
        } else {
          selected = command.from.matches(line, index + 1, last);
          if (selected && !command.to.matches(line, index + 1, last)) active[slot] = true;
        }
        if (!selected) return;
        switch (command.action.kind) {
          case 'Print':
            put(out, `${line}\n`);
            break;
          case 'Delete':
            deleted = true;
            break;
          case 'Quit':
            quit = true;
            break;
          case 'Substitute': {
            command.action.pattern.lastIndex = 0;
            const changed = command.action.pattern.test(line);
            command.action.pattern.lastIndex = 0;
            if (changed) {
              line = line.replace(command.action.pattern, command.action.replacement);
              if (command.action.print) put(out, `${line}\n`);
            }
            break;
          }
        }
      });
      if (!deleted && !quietly) put(out, `${line}\n`);
      if (quit) break;
    }
  };

  if (!inPlace) {
    const lines = allLines(context, operands);
    if (lines === undefined) return 1;
    filter(lines, context.out);
    return 0;
  }
  let status = 0;
  for (const name of operands) {
    const lines = allLines(context, [name]);
    const path = context.shell.resolve(name);
    if (lines === undefined || path === undefined) {
      status = 1;
      continue;
    }
    const buffer = new BufferSink(context.shell.limits.memoryBytes);
    filter(lines, buffer);
    const failed = context.shell.writeAll(path, buffer.bytes());
    if (failed !== undefined) status = fsProblem(context, failed);
  }
  return status;
};

// --- the rest ----------------------------------------------------------------------

function evaluateTest(context: CommandContext, args: readonly string[]): boolean | undefined {
  const first = args[0];
  if (first === undefined) return false;
  if (first === '!') {
    const inner = evaluateTest(context, args.slice(1));
    return inner === undefined ? undefined : !inner;
  }
  const and = args.indexOf('-a');
  const or = args.indexOf('-o');
  if (or > 0) {
    const left = evaluateTest(context, args.slice(0, or));
    const right = evaluateTest(context, args.slice(or + 1));
    return left === undefined || right === undefined ? undefined : left || right;
  }
  if (and > 0) {
    const left = evaluateTest(context, args.slice(0, and));
    const right = evaluateTest(context, args.slice(and + 1));
    return left === undefined || right === undefined ? undefined : left && right;
  }
  if (args.length === 1) return first !== '';
  const second = args[1] ?? '';
  if (args.length === 2) {
    if (first === '-z') return second === '';
    if (first === '-n') return second !== '';
    if (first === '-e' || first === '-f' || first === '-d' || first === '-s') {
      const path = context.shell.resolve(second);
      if (path === undefined) return false;
      const info = context.shell.fs.stat(path);
      if (!info.ok) return false;
      if (first === '-f') return info.value.kind === 'File';
      if (first === '-d') return info.value.kind === 'Directory';
      if (first === '-s') return info.value.size > 0;
      return true;
    }
    complain(context, `unknown test ${first}`);
    return undefined;
  }
  const third = args[2] ?? '';
  if (args.length === 3) {
    if (second === '=' || second === '==') return first === third;
    if (second === '!=') return first !== third;
    const numeric = ['-eq', '-ne', '-lt', '-le', '-gt', '-ge'];
    if (numeric.includes(second)) {
      if (!/^-?[0-9]+$/.test(first) || !/^-?[0-9]+$/.test(third)) {
        complain(context, `${second} compares whole numbers`);
        return undefined;
      }
      const a = Number(first);
      const b = Number(third);
      return second === '-eq' ? a === b : second === '-ne' ? a !== b : second === '-lt' ? a < b : second === '-le' ? a <= b : second === '-gt' ? a > b : a >= b;
    }
  }
  complain(context, `cannot evaluate: ${args.join(' ')}`);
  return undefined;
}

const test: CommandRun = (context) => {
  let args = context.args;
  if (context.name === '[') {
    if (args[args.length - 1] !== ']') {
      complain(context, 'missing ]');
      return 2;
    }
    args = args.slice(0, -1);
  }
  const result = evaluateTest(context, args);
  return result === undefined ? 2 : result ? 0 : 1;
};

const exportCommand: CommandRun = (context) => {
  for (const arg of context.args) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=([\s\S]*)$/.exec(arg);
    if (match !== null) context.shell.env.set(match[1] ?? '', match[2] ?? '');
    else if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(arg)) {
      complain(context, `not a variable name: ${arg}`);
      return 1;
    }
  }
  return 0;
};

const unset: CommandRun = (context) => {
  for (const name of context.args) context.shell.env.delete(name);
  return 0;
};

const env: CommandRun = (context) => {
  if (context.args.length > 0) {
    complain(context, 'takes no arguments here; write NAME=value before a command instead');
    return 2;
  }
  for (const [name, value] of [...context.shell.env].sort(([a], [b]) => (a < b ? -1 : 1))) put(context.out, `${name}=${value}\n`);
  return 0;
};

const basename: CommandRun = (context) => {
  if (tooMany(context, context.args, 2)) return 2;
  const name = context.args[0];
  if (name === undefined) {
    complain(context, 'a path is needed');
    return 2;
  }
  const trimmed = name.replace(/\/+$/, '');
  let base = trimmed === '' ? '/' : trimmed.slice(trimmed.lastIndexOf('/') + 1);
  const suffix = context.args[1];
  if (suffix !== undefined && base !== suffix && base.endsWith(suffix)) base = base.slice(0, -suffix.length);
  put(context.out, `${base}\n`);
  return 0;
};

const dirname: CommandRun = (context) => {
  if (tooMany(context, context.args, 1)) return 2;
  const name = context.args[0];
  if (name === undefined) {
    complain(context, 'a path is needed');
    return 2;
  }
  const trimmed = name.replace(/\/+$/, '');
  const cut = trimmed.lastIndexOf('/');
  put(context.out, `${cut < 0 ? '.' : cut === 0 ? '/' : trimmed.slice(0, cut)}\n`);
  return 0;
};

const which: CommandRun = (context) => {
  const names = context.name === 'command' ? (context.args[0] === '-v' ? context.args.slice(1) : undefined) : context.args;
  if (names === undefined) {
    complain(context, 'only `command -v NAME` exists');
    return 2;
  }
  let status = 0;
  for (const name of names) {
    if (COMMANDS.has(name)) put(context.out, context.name === 'type' ? `${name} is a shell builtin\n` : `${name}\n`);
    else if (context.shell.tools.has(name)) put(context.out, context.name === 'type' ? `${name} is a WebAssembly tool of the sandbox\n` : `${name}\n`);
    else {
      if (context.name === 'type') complain(context, `${name}: not found`);
      status = 1;
    }
  }
  return status;
};

const xargs: CommandRun = (context) => {
  const parsed = options(context, '', 'nI', '');
  if (parsed === undefined) return 2;
  if (parsed.values.has('I')) {
    complain(context, '-I is not supported');
    return 2;
  }
  const decoded = utf8Decode(context.stdin);
  if (decoded.kind !== 'Text') {
    complain(context, 'standard input: not UTF-8 text');
    return 1;
  }
  const items = decoded.text.split(/\s+/).filter((item) => item !== '');
  const command = parsed.operands.length === 0 ? ['echo'] : parsed.operands;
  const given = parsed.values.get('n');
  const per = given === undefined ? items.length : count(context, given, '-n');
  if (per === undefined || (given !== undefined && per === 0)) return 2;
  let status = 0;
  if (items.length === 0) return 0;
  for (let i = 0; i < items.length; i += Math.max(1, per)) {
    const result = context.shell.invoke([...command, ...items.slice(i, i + Math.max(1, per))], new Uint8Array(0), context.out, context.err);
    if (result !== 0) status = 123;
  }
  return status;
};

const seq: CommandRun = (context) => {
  const numbers = context.args.map((arg) => (/^-?[0-9]+$/.test(arg) ? Number(arg) : Number.NaN));
  if (numbers.length === 0 || numbers.length > 3 || numbers.some((n) => Number.isNaN(n))) {
    complain(context, 'usage: seq [FIRST [STEP]] LAST, with whole numbers');
    return 2;
  }
  const last = numbers[numbers.length - 1] ?? 0;
  const first = numbers.length > 1 ? (numbers[0] ?? 1) : 1;
  const step = numbers.length > 2 ? (numbers[1] ?? 1) : 1;
  if (step === 0) {
    complain(context, 'the step cannot be zero');
    return 2;
  }
  let produced = 0;
  for (let n = first; step > 0 ? n <= last : n >= last; n += step) {
    if ((++produced & 0xff) === 0) context.shell.tick();
    put(context.out, `${n}\n`);
  }
  return 0;
};

const exit: CommandRun = (context) => {
  // Too many operands is an error the shell survives, as in bash; a status that is not a number ends it with 2.
  if (tooMany(context, context.args, 1)) return 2;
  const given = context.args[0];
  if (given !== undefined && !/^[0-9]+$/.test(given)) {
    complain(context, `${given}: not a whole number`);
    throw new ExitRequested(2);
  }
  throw new ExitRequested(given === undefined ? context.shell.status : Number(given) & 0xff);
};

const help: CommandRun = (context) => {
  const tools = [...context.shell.tools.keys()].sort();
  put(
    context.out,
    [
      'Built-in commands:',
      `  ${[...COMMANDS.keys()].sort().join(' ')}`,
      ...(tools.length === 0
        ? ['There are no other commands, and no native binaries.']
        : [
            'Tools, each a WebAssembly program (there are no other commands, and no native binaries):',
            `  ${tools.join(' ')}`,
            'A tool cannot start another program, and it is not stopped by the time limit of the',
            'command line: one that never ends is ended with the whole sandbox, a while after that limit.',
          ]),
      'The command language: pipes |, && || ; !, quotes, $NAME, $(command), NAME=value,',
      'redirections < > >> 2> 2>&1, here-documents <<WORD. No loops, conditions or functions:',
      'use run_code or run_python for those. Regular expressions are JavaScript regular expressions.',
      '',
    ].join('\n'),
  );
  return 0;
};

export const COMMANDS: ReadonlyMap<string, CommandRun> = new Map<string, CommandRun>([
  ['echo', echo],
  ['printf', printf],
  ['cat', cat],
  ['pwd', pwd],
  ['cd', cd],
  ['ls', ls],
  ['mkdir', mkdir],
  ['rm', rm],
  ['rmdir', rmdir],
  ['mv', mv],
  ['cp', cp],
  ['touch', touch],
  ['tee', tee],
  ['head', head],
  ['tail', tail],
  ['wc', wc],
  ['grep', grep],
  ['find', find],
  ['sort', sort],
  ['uniq', uniq],
  ['cut', cut],
  ['tr', tr],
  ['sed', sed],
  ['test', test],
  ['[', test],
  ['true', () => 0],
  ['false', () => 1],
  [':', () => 0],
  ['export', exportCommand],
  ['unset', unset],
  ['env', env],
  ['basename', basename],
  ['dirname', dirname],
  ['which', which],
  ['type', which],
  ['command', which],
  ['xargs', xargs],
  ['seq', seq],
  ['exit', exit],
  ['help', help],
]);
