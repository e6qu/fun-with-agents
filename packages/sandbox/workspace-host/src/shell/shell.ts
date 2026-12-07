// The shell executor (T8, section 7): runs a parsed command line on the
// workspace thread. A command is a built-in, or one of the WASI tools the host
// provides (7.4); both work on the same synchronous filesystem view as the
// other executors, and there are no native binaries. Commands run one after
// another, so a pipe is a bounded buffer between two commands and nothing is
// ever held past the configured limits.

import { WorkspacePath, describeFsError, utf8Decode, utf8Encode } from '@fwa/core';
import type { FsError, ProcessEnd, SyncFs } from '@fwa/core';
import { describeShellSyntaxError, globAccepts, globCanDescend, globStart, globStep, hasGlobCharacters, parseGlob, parseShell } from '@fwa/workspace-core';
import type { Command, Glob, GlobProgress, Pipeline, Redirect, Script, Word } from '@fwa/workspace-core';
import { COMMANDS } from './shell-commands.ts';

export interface ShellLimits {
  readonly wallMs: number;
  /** The most any one pipe, or anything a command holds at once, may take. */
  readonly memoryBytes: number;
  readonly outputBytes: number;
}

export interface ShellRun {
  readonly fs: SyncFs;
  readonly cwd: WorkspacePath;
  readonly command: string;
  readonly limits: ShellLimits;
  readonly now: () => number;
  /** The WASI tools of this host, by command name (7.4). A built-in of the same name comes first. */
  readonly tools: ReadonlyMap<string, ShellTool>;
}

export interface ShellResult {
  readonly end: ProcessEnd;
  readonly stdout: Uint8Array;
  readonly stderr: Uint8Array;
}

/** Ends the whole run: a limit was hit. */
export class LimitHit {
  readonly limit: 'Time' | 'Memory' | 'Output';
  constructor(limit: 'Time' | 'Memory' | 'Output') {
    this.limit = limit;
  }
}

/** Ends the whole run with a status: the `exit` command. */
export class ExitRequested {
  readonly code: number;
  constructor(code: number) {
    this.code = code;
  }
}

export interface Sink {
  readonly write: (bytes: Uint8Array) => void;
}

/** A pipe, or the collected output of a substitution: held in memory, so bounded. */
export class BufferSink implements Sink {
  private readonly chunks: Uint8Array[] = [];
  private size = 0;
  private readonly cap: number;

  constructor(cap: number) {
    this.cap = cap;
  }

  write(bytes: Uint8Array): void {
    if (this.size + bytes.length > this.cap) throw new LimitHit('Memory');
    this.chunks.push(bytes);
    this.size += bytes.length;
  }

  bytes(): Uint8Array {
    const out = new Uint8Array(this.size);
    let offset = 0;
    for (const chunk of this.chunks) {
      out.set(chunk, offset);
      offset += chunk.length;
    }
    return out;
  }
}

/** The run's own output: what passes the cap is dropped and the run is reported as cut short (S7). */
class CappedSink implements Sink {
  private readonly chunks: Uint8Array[] = [];
  private size = 0;
  private readonly budget: { used: number; readonly cap: number; exceeded: boolean };

  constructor(budget: { used: number; readonly cap: number; exceeded: boolean }) {
    this.budget = budget;
  }

  write(bytes: Uint8Array): void {
    const room = this.budget.cap - this.budget.used;
    const taken = bytes.length > room ? bytes.slice(0, Math.max(0, room)) : bytes;
    if (bytes.length > room) this.budget.exceeded = true;
    if (taken.length === 0) return;
    this.chunks.push(taken);
    this.size += taken.length;
    this.budget.used += taken.length;
  }

  bytes(): Uint8Array {
    const out = new Uint8Array(this.size);
    let offset = 0;
    for (const chunk of this.chunks) {
      out.set(chunk, offset);
      offset += chunk.length;
    }
    return out;
  }
}

const NULL_SINK: Sink = { write: () => undefined };

/** What a command is given. */
export interface CommandContext {
  readonly name: string;
  readonly args: readonly string[];
  readonly stdin: Uint8Array;
  readonly out: Sink;
  readonly err: Sink;
  readonly shell: Shell;
}

/** A built-in command: returns its exit status. */
export type CommandRun = (context: CommandContext) => number;

/** What a WASI tool is given when the shell runs it. */
export interface ToolRun {
  /** The command name and its arguments. */
  readonly argv: readonly string[];
  /** The shell's variables as they stand, with `PWD` the directory the command runs in. */
  readonly env: readonly (readonly [string, string])[];
  readonly stdin: Uint8Array;
  readonly out: Sink;
  readonly err: Sink;
  /**
   * True once the run's own output has passed its cap. A built-in is ended by
   * the time limit; a tool has none it can be made to check (7.1), so it is
   * stopped here instead of running on with its output dropped.
   */
  readonly outputFull: () => boolean;
}

/** A WASI tool as the shell sees it: runs to its end and returns its exit status. */
export type ShellTool = (run: ToolRun) => number;

export function put(sink: Sink, text: string): void {
  if (text !== '') sink.write(utf8Encode(text));
}

const READ_CHUNK = 64 * 1024;

export class Shell {
  readonly fs: SyncFs;
  readonly env = new Map<string, string>();
  readonly limits: ShellLimits;
  readonly tools: ReadonlyMap<string, ShellTool>;
  cwd: WorkspacePath;
  status = 0;
  private readonly run: ShellRun;
  private readonly now: () => number;
  private readonly deadline: number;
  private readonly outputFull: () => boolean;
  /** The status of the last command substitution of the command being expanded, if it had one. */
  private substituted: number | undefined = undefined;

  constructor(run: ShellRun, outputFull: () => boolean, deadline: number) {
    this.run = run;
    this.fs = run.fs;
    this.cwd = run.cwd;
    this.limits = run.limits;
    this.tools = run.tools;
    this.now = run.now;
    this.outputFull = outputFull;
    this.deadline = deadline;
    this.env.set('PWD', run.cwd);
    this.env.set('HOME', run.cwd);
  }

  /**
   * The cooperative limits (7.1), called between commands and between pieces of
   * work inside one: the time limit, and the output cap, so a built-in that
   * keeps writing past it ends then rather than at the time limit.
   */
  tick(): void {
    if (this.outputFull()) throw new LimitHit('Output');
    if (this.now() > this.deadline) throw new LimitHit('Time');
  }

  /**
   * Runs a script as a subshell does, as `$(...)` and the commands of a pipeline
   * run: it starts with this shell's variables, directory and status, and what it
   * changes, `exit` included, stays inside it. Returns its status.
   */
  subshell(script: Script, stdin: Uint8Array, out: Sink, err: Sink): number {
    return this.inChild((child) => {
      child.runScript(script, stdin, out, err);
      return child.status;
    });
  }

  /** Runs `work` in a copy of this shell: what it changes, `exit` included, stays in the copy. */
  private inChild(work: (child: Shell) => number): number {
    const child = new Shell(this.run, this.outputFull, this.deadline);
    child.env.clear();
    for (const [name, value] of this.env) child.env.set(name, value);
    child.cwd = this.cwd;
    child.status = this.status;
    try {
      return work(child);
    } catch (cause) {
      if (cause instanceof ExitRequested) return cause.code;
      throw cause;
    }
  }

  resolve(text: string): WorkspacePath | undefined {
    const resolved = WorkspacePath.resolve(this.cwd, text);
    return resolved.ok ? resolved.value : undefined;
  }

  /** Reads a file piece by piece. Returns the error that stopped it, if one did. */
  readChunks(path: WorkspacePath, each: (chunk: Uint8Array) => 'More' | 'Enough'): FsError | undefined {
    let offset = 0;
    for (;;) {
      this.tick();
      const chunk = this.fs.read(path, offset, READ_CHUNK);
      if (!chunk.ok) return chunk.error;
      if (chunk.value.length === 0) return undefined;
      offset += chunk.value.length;
      if (each(chunk.value) === 'Enough') return undefined;
      if (chunk.value.length < READ_CHUNK) return undefined;
    }
  }

  /** Reads a whole file into memory, within the memory limit. */
  readAll(path: WorkspacePath): { readonly ok: true; readonly bytes: Uint8Array } | { readonly ok: false; readonly error: FsError } {
    const buffer = new BufferSink(this.limits.memoryBytes);
    const failed = this.readChunks(path, (chunk) => {
      buffer.write(chunk);
      return 'More';
    });
    return failed === undefined ? { ok: true, bytes: buffer.bytes() } : { ok: false, error: failed };
  }

  /** Replaces a file's content, creating the file if it is not there. */
  writeAll(path: WorkspacePath, bytes: Uint8Array): FsError | undefined {
    const existing = this.fs.stat(path);
    if (existing.ok) {
      const cut = this.fs.truncate(path, 0);
      if (!cut.ok) return cut.error;
    } else {
      const made = this.fs.create(path, 0o644);
      if (!made.ok) return made.error;
    }
    const written = this.fs.write(path, 0, bytes);
    return written.ok ? undefined : written.error;
  }

  /** Runs one command by name, as `xargs` and the interpreter do. */
  invoke(argv: readonly string[], stdin: Uint8Array, out: Sink, err: Sink): number {
    const name = argv[0];
    if (name === undefined) return 0;
    this.tick();
    // A name is a built-in first, then a tool of the host. Nothing is looked up in the workspace:
    // a file there is never run because of its name (7.4).
    const command = COMMANDS.get(name);
    if (command !== undefined) return command({ name, args: argv.slice(1), stdin, out, err, shell: this });
    const tool = this.tools.get(name);
    if (tool !== undefined) {
      const env: (readonly [string, string])[] = [...this.env].filter(([variable]) => variable !== 'PWD');
      env.push(['PWD', this.cwd]);
      // Checked before as well as after: once the cap is passed, nothing a tool could say would be kept.
      if (this.outputFull()) throw new LimitHit('Output');
      const status = tool({ argv, env, stdin, out, err, outputFull: this.outputFull });
      if (this.outputFull()) throw new LimitHit('Output');
      return status;
    }
    const hint = name === 'python' || name === 'python3' || name === 'pip' ? ' Python runs with the run_python tool.' : name === 'node' || name === 'npm' || name === 'npx' ? ' JavaScript runs with the run_code tool.' : '';
    put(err, `${name}: command not found. This shell has its built-in commands and the tools \`help\` lists, and no others.${hint}\n`);
    return 127;
  }

  // --- expansion -------------------------------------------------------------------

  /** A word as one string: no splitting, no file-name matching. */
  expandToText(word: Word, err: Sink): string {
    let text = '';
    for (const part of word.parts) {
      switch (part.kind) {
        case 'Literal':
        case 'Bare':
          text += part.text;
          break;
        case 'Variable':
          text += this.env.get(part.name) ?? '';
          break;
        case 'Status':
          text += String(this.status);
          break;
        case 'Substitution':
          text += this.substitute(part.script, err);
          break;
      }
    }
    return text;
  }

  private substitute(script: Script, err: Sink): string {
    const buffer = new BufferSink(this.limits.memoryBytes);
    this.substituted = this.subshell(script, new Uint8Array(0), buffer, err);
    const decoded = utf8Decode(buffer.bytes());
    if (decoded.kind !== 'Text') throw new ExpansionFailed('the output of a command substitution `$(...)` is not UTF-8 text');
    return decoded.text.replace(/\n+$/, '');
  }

  /** A word as the arguments it becomes: unquoted values split at white space, unquoted patterns match file names. */
  expand(word: Word, err: Sink): string[] {
    interface Field {
      /** The text, and for each character whether it was quoted. */
      text: string;
      pattern: string;
      globbable: boolean;
      present: boolean;
    }
    const fresh = (): Field => ({ text: '', pattern: '', globbable: false, present: false });
    const fields: Field[] = [fresh()];
    const current = (): Field => {
      const last = fields[fields.length - 1];
      if (last !== undefined) return last;
      const made = fresh();
      fields.push(made);
      return made;
    };
    const quoted = (text: string): void => {
      const field = current();
      field.text += text;
      field.pattern += text.replace(/[\\*?[\]{}]/g, '\\$&');
      field.present = true;
    };
    const bare = (text: string): void => {
      if (text === '') return;
      const field = current();
      field.text += text;
      field.pattern += text;
      field.present = true;
      if (hasGlobCharacters(text)) field.globbable = true;
    };
    const split = (value: string): void => {
      const pieces = value.split(/[ \t\n]+/);
      pieces.forEach((piece, index) => {
        if (index > 0) fields.push(fresh());
        if (piece !== '') {
          // The pieces of a value are text, not patterns to this shell: they are split but not matched against file names.
          quoted(piece);
        }
      });
    };
    for (const part of word.parts) {
      switch (part.kind) {
        case 'Literal':
          quoted(part.text);
          break;
        case 'Bare':
          bare(part.text);
          break;
        case 'Variable': {
          const value = this.env.get(part.name) ?? '';
          if (part.quoted) quoted(value);
          else split(value);
          break;
        }
        case 'Status':
          quoted(String(this.status));
          break;
        case 'Substitution': {
          const value = this.substitute(part.script, err);
          if (part.quoted) quoted(value);
          else split(value);
          break;
        }
      }
    }
    const out: string[] = [];
    for (const field of fields) {
      if (!field.present) continue;
      if (!field.globbable) {
        out.push(field.text);
        continue;
      }
      const matches = this.matchFiles(field.pattern);
      // A pattern that matches nothing stays as it was written, as in the POSIX shell.
      if (matches.length === 0) out.push(field.text);
      else out.push(...matches);
    }
    return out;
  }

  /** The existing paths a pattern matches, spelled the way the pattern was: relative ones stay relative. */
  private matchFiles(pattern: string): string[] {
    const absolute = pattern.startsWith('/');
    const relative = absolute ? pattern.replace(/^\/+/, '') : pattern;
    if (relative === '') return [];
    const glob = parseGlob(relative);
    if (!glob.ok) return [];
    const base = absolute ? WorkspacePath.root : this.cwd;
    const hidden = /(^|\/)\./.test(relative);
    const out: string[] = [];
    this.walkGlob(glob.value, globStart(glob.value), base, absolute ? '/' : '', hidden, out);
    return out.sort();
  }

  private walkGlob(glob: Glob, progress: GlobProgress, directory: WorkspacePath, prefix: string, hidden: boolean, out: string[]): void {
    this.tick();
    const listed = this.fs.list(directory);
    if (!listed.ok) return;
    for (const entry of listed.value) {
      const name = WorkspacePath.base(entry.path);
      // As in every shell, a pattern does not match a dot-file unless it names the dot.
      if (name.startsWith('.') && !hidden) continue;
      const next = globStep(glob, progress, name);
      const spelled = `${prefix}${name}`;
      if (globAccepts(glob, next)) out.push(spelled);
      if (entry.kind === 'Directory' && globCanDescend(glob, next)) this.walkGlob(glob, next, entry.path, `${spelled}/`, hidden, out);
    }
  }

  // --- execution -------------------------------------------------------------------

  runScript(script: Script, stdin: Uint8Array, out: Sink, err: Sink): void {
    for (const step of script.steps) {
      if (step.connector === 'And' && this.status !== 0) continue;
      if (step.connector === 'Or' && this.status === 0) continue;
      this.runPipeline(step.pipeline, stdin, out, err);
    }
  }

  private runPipeline(pipeline: Pipeline, stdin: Uint8Array, out: Sink, err: Sink): void {
    // A command alone runs in this shell, so `cd` and `x=1` last; each command of a longer pipeline runs in a subshell.
    const run =
      pipeline.commands.length === 1
        ? (command: Command, input: Uint8Array, into: Sink): number => this.runCommand(command, input, into, err)
        : (command: Command, input: Uint8Array, into: Sink): number => this.inChild((child) => child.runCommand(command, input, into, err));
    let input = stdin;
    let status = 0;
    pipeline.commands.forEach((command, index) => {
      const last = index === pipeline.commands.length - 1;
      if (last) {
        status = run(command, input, out);
      } else {
        const pipe = new BufferSink(this.limits.memoryBytes);
        run(command, input, pipe);
        input = pipe.bytes();
      }
    });
    this.status = pipeline.negated ? (status === 0 ? 1 : 0) : status;
  }

  private runCommand(command: Command, stdin: Uint8Array, out: Sink, err: Sink): number {
    this.tick();
    this.substituted = undefined;
    let assigned: { readonly name: string; readonly value: string }[];
    let argv: string[];
    try {
      assigned = command.assignments.map((assignment) => ({ name: assignment.name, value: this.expandToText(assignment.value, err) }));
      argv = command.words.flatMap((word) => this.expand(word, err));
    } catch (cause) {
      if (!(cause instanceof ExpansionFailed)) throw cause;
      put(err, `sh: ${cause.detail}\n`);
      return 1;
    }
    // A command with no name has the status of its last command substitution, or 0 (POSIX 2.9.1).
    if (argv.length === 0 && command.redirects.length === 0) {
      for (const { name, value } of assigned) this.env.set(name, value);
      return this.substituted ?? 0;
    }

    const streams = { stdin, out, err };
    for (const redirect of command.redirects) {
      const failure = this.redirect(redirect, streams);
      if (failure !== undefined) {
        put(err, `${argv[0] ?? 'sh'}: ${failure}\n`);
        return 1;
      }
    }
    if (argv.length === 0) return this.substituted ?? 0;

    // `NAME=value command`: the value holds for this command only.
    const saved = assigned.map(({ name }) => ({ name, value: this.env.get(name) }));
    for (const { name, value } of assigned) this.env.set(name, value);
    try {
      return this.invoke(argv, streams.stdin, streams.out, streams.err);
    } finally {
      for (const { name, value } of saved) {
        if (value === undefined) this.env.delete(name);
        else this.env.set(name, value);
      }
    }
  }

  private redirect(redirect: Redirect, streams: { stdin: Uint8Array; out: Sink; err: Sink }): string | undefined {
    try {
      return this.openRedirect(redirect, streams);
    } catch (cause) {
      if (cause instanceof ExpansionFailed) return cause.detail;
      throw cause;
    }
  }

  private openRedirect(redirect: Redirect, streams: { stdin: Uint8Array; out: Sink; err: Sink }): string | undefined {
    const err = streams.err;
    switch (redirect.kind) {
      case 'ErrToOut':
        streams.err = streams.out;
        return undefined;
      case 'OutToErr':
        streams.out = streams.err;
        return undefined;
      case 'Text':
        streams.stdin = utf8Encode(this.expandToText(redirect.text, err));
        return undefined;
      case 'In': {
        const name = this.expandToText(redirect.from, err);
        if (name === '/dev/null') {
          streams.stdin = new Uint8Array(0);
          return undefined;
        }
        const path = this.resolve(name);
        if (path === undefined) return `${name}: not a path in the workspace`;
        const read = this.readAll(path);
        if (!read.ok) return describeFsError(read.error);
        streams.stdin = read.bytes;
        return undefined;
      }
      case 'Out': {
        const name = this.expandToText(redirect.to, err);
        const sink = this.fileSink(name, redirect.mode);
        if (!sink.ok) return sink.problem;
        if (redirect.stream === 'Stdout') streams.out = sink.sink;
        else streams.err = sink.sink;
        return undefined;
      }
    }
  }

  /** A sink that writes straight into a file, so redirected output of any size is never held in memory. */
  fileSink(name: string, mode: 'Truncate' | 'Append'): { readonly ok: true; readonly sink: Sink } | { readonly ok: false; readonly problem: string } {
    // The one device name there is: output sent to it is dropped.
    if (name === '/dev/null') return { ok: true, sink: NULL_SINK };
    const path = this.resolve(name);
    if (path === undefined) return { ok: false, problem: `${name}: not a path in the workspace` };
    const existing = this.fs.stat(path);
    let offset = 0;
    if (existing.ok) {
      if (existing.value.kind === 'Directory') return { ok: false, problem: `${name}: is a directory` };
      if (mode === 'Truncate') {
        const cut = this.fs.truncate(path, 0);
        if (!cut.ok) return { ok: false, problem: describeFsError(cut.error) };
      } else {
        offset = existing.value.size;
      }
    } else {
      const made = this.fs.create(path, 0o644);
      if (!made.ok) return { ok: false, problem: describeFsError(made.error) };
    }
    const fs = this.fs;
    return {
      ok: true,
      sink: {
        write: (bytes) => {
          const written = fs.write(path, offset, bytes);
          // The file was checked when it was opened; a failure now is the store's (a size limit, a sealed layer) and ends the run.
          if (!written.ok) throw new WriteFailed(describeFsError(written.error));
          offset += bytes.length;
        },
      },
    };
  }
}

/** A word could not be expanded: the command it belongs to fails, and is not run. */
class ExpansionFailed {
  readonly detail: string;
  constructor(detail: string) {
    this.detail = detail;
  }
}

/** A write to a redirected file failed after the file was opened. */
class WriteFailed {
  readonly detail: string;
  constructor(detail: string) {
    this.detail = detail;
  }
}

/** Runs a command line to its end. Everything it wrote is committed by the caller. */
export function runShell(run: ShellRun): ShellResult {
  const budget = { used: 0, cap: run.limits.outputBytes, exceeded: false };
  const stdout = new CappedSink(budget);
  const stderr = new CappedSink(budget);
  const finish = (end: ProcessEnd): ShellResult => ({
    // Output past the cap was dropped: the run is reported as cut short, however it ended itself (S7, 7.1).
    end: budget.exceeded && (end.kind === 'Exited' || (end.kind === 'LimitExceeded' && end.limit === 'Time')) ? { kind: 'LimitExceeded', limit: 'Output' } : end,
    stdout: stdout.bytes(),
    stderr: stderr.bytes(),
  });

  const parsed = parseShell(run.command);
  if (!parsed.ok) {
    put(stderr, `sh: ${describeShellSyntaxError(parsed.error)}\n`);
    return finish({ kind: 'Exited', code: 2 });
  }
  const shell = new Shell(run, () => budget.exceeded, run.now() + run.limits.wallMs);
  try {
    shell.runScript(parsed.value, new Uint8Array(0), stdout, stderr);
    return finish({ kind: 'Exited', code: shell.status });
  } catch (cause) {
    if (cause instanceof LimitHit) return finish({ kind: 'LimitExceeded', limit: cause.limit });
    if (cause instanceof ExitRequested) return finish({ kind: 'Exited', code: cause.code });
    if (cause instanceof WriteFailed) {
      put(stderr, `sh: ${cause.detail}\n`);
      return finish({ kind: 'Exited', code: 1 });
    }
    throw cause;
  }
}
