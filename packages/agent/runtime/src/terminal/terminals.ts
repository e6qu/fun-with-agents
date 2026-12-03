// The user's terminals (design 32.5, D58): the session's sandbox shell, run
// for the user in the main agent's working tree. Each command is a program of
// the session in the realm, with the root role's program access, no tools and
// the program limits. Every terminal and every run is kept in a log of its
// own, `terminals`, as the user's; nothing here reaches a model, a signal or
// the agent's log.
//
// A tab keeps its directory and variables between commands: they are set
// before each command and read back after it, behind a marker made afresh for
// the run, so nothing the command writes can pass for them.
//
// This module is loaded the first time a client asks for the terminals, so a
// host that never shows them never evaluates it.

import { ActorId, Count, ExecutionId, WorkspacePath, err, none, ok, some, textPayload } from '@fwa/core';
import type { LayerId, Millis, Option, ProcessEnd, ProcessLimits, ProgramAccess, Result } from '@fwa/core';
import { client, parseJson } from '@fwa/codec';
import type { ProcessResult, Store, StoredEvent, Workspace } from '@fwa/ports';
import { describeShellSyntaxError, parseShell } from '@fwa/workspace-core';

/** The session's log of the user's terminals. No conversation has this name: each is `directory`, `main` or beneath `main`. */
export const TERMINALS_LOG = logName('terminals');

/** The version of the stored events' shape. */
const EVENT_VERSION = 1;

/** Room past the output limit for the directory and variables a run reports; the user's own output is held to the limit. */
const STATE_RESERVE_BYTES = 64 * 1024;

/** A page of the log stops growing past this many characters, so an answer stays a size a client can take; it always holds one event. */
const PAGE_CHARS = 4 * 1024 * 1024;

/** How many stored events are folded at a time when the log is read on loading. */
const FOLD_CHUNK = 200;

const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function logName(text: string): ActorId {
  const parsed = ActorId.parse(text);
  if (parsed.ok) return parsed.value;
  throw new Error(`not a log name: ${text}`);
}

function count(value: number): Count {
  if (Count.is(value)) return value;
  throw new Error(`not a count: ${String(value)}`);
}

/** Where, and as whom, a user's command runs: the main agent's layer and working directory, the root role's access, the program limits. */
export interface TerminalPlace {
  readonly layer: LayerId;
  readonly workingDirectory: WorkspacePath;
  readonly limits: ProcessLimits;
  readonly access: ProgramAccess;
}

export interface TerminalsDeps {
  readonly store: Store;
  readonly workspace: Workspace;
  readonly now: () => Millis;
  /** Why the user may not run commands in this session, when they may not. */
  readonly refusal: Option<string>;
  /** Read at each command: the main agent's layer can change between two. */
  readonly place: () => TerminalPlace;
}

interface Running {
  readonly run: number;
  readonly execution: ExecutionId;
  stopped: boolean;
}

interface Terminal {
  name: string;
  open: boolean;
  cwd: WorkspacePath;
  env: readonly client.TerminalVariable[];
  /** How many runs it has had. */
  runs: number;
  running: Option<Running>;
}

type Refusal = Result<never, client.ClientError>;

function badRequest(detail: string): Refusal {
  return err({ kind: 'BadRequest', detail });
}

function notFound(detail: string): Refusal {
  return err({ kind: 'NotFound', detail });
}

/** A run's id in the realm: the service's own nonce, so that no two loads of the log make the same one. */
function executionId(nonce: string, terminal: number, run: number): ExecutionId {
  const text = `terminal.${nonce}.${terminal}.${run}`;
  if (ExecutionId.is(text)) return text;
  throw new Error(`cannot form an execution id from "${text}"`);
}

function randomHex(bytes: number): string {
  const values = crypto.getRandomValues(new Uint8Array(bytes));
  return [...values].map((value) => value.toString(16).padStart(2, '0')).join('');
}

/** `text` as one word of the shell, quoted so that nothing in it is expanded. */
function quote(text: string): string {
  return `'${text.replaceAll("'", "'\\''")}'`;
}

/** Where `needle` last starts in `haystack`, or -1. */
function lastIndexOf(haystack: Uint8Array, needle: Uint8Array): number {
  outer: for (let start = haystack.length - needle.length; start >= 0; start -= 1) {
    for (let at = 0; at < needle.length; at += 1) if (haystack[start + at] !== needle[at]) continue outer;
    return start;
  }
  return -1;
}

const decoder = new TextDecoder('utf-8');
const encoder = new TextEncoder();

/** The directory and variables a run reports after the marker line, or `None` when they do not read as the wrapper writes them. */
function readState(text: string): Option<{ readonly status: number; readonly cwd: WorkspacePath; readonly env: readonly client.TerminalVariable[] }> {
  const lines = text.split('\n');
  const [head, pwd] = lines;
  if (head === undefined || pwd === undefined) return none;
  const status = /^\S+ ([0-9]+)$/.exec(head);
  if (status === null) return none;
  const cwd = WorkspacePath.parse(pwd);
  if (!cwd.ok) return none;
  // `env` writes `NAME=value` lines; a line that is not one continues the value before it, which had a line break.
  const env: { name: string; value: string }[] = [];
  const rest = lines.slice(2);
  if (rest[rest.length - 1] === '') rest.pop();
  for (const line of rest) {
    const equals = line.indexOf('=');
    const name = equals > 0 ? line.slice(0, equals) : '';
    const last = env[env.length - 1];
    if (VARIABLE_NAME.test(name)) env.push({ name, value: line.slice(equals + 1) });
    else if (last !== undefined) last.value += `\n${line}`;
    else return none;
  }
  return some({ status: Number(status[1]), cwd: cwd.value, env: env.filter((variable) => variable.name !== 'PWD') });
}

/** The user's terminals of one session. */
export class Terminals {
  private readonly deps: TerminalsDeps;
  private readonly terminals = new Map<number, Terminal>();
  private readonly nonce = randomHex(8);
  /** Who waits for which run to end, by `terminal:run`. */
  private readonly waiting = new Map<string, (() => void)[]>();
  private nextSeq = 0;

  /** Folds the log; a run it started and never ended was cut short by a restart, and is ended as lost now. */
  constructor(deps: TerminalsDeps) {
    this.deps = deps;
    const last = deps.store.lastSeq(TERMINALS_LOG);
    const end = last.kind === 'Some' ? last.value + 1 : 0;
    for (let from = 0; from < end; from += FOLD_CHUNK) {
      for (const stored of deps.store.readEvents(TERMINALS_LOG, from, Math.min(end, from + FOLD_CHUNK) - 1)) this.fold(parseStored(stored));
    }
    this.nextSeq = end;
    for (const [number, terminal] of this.terminals) {
      if (terminal.running.kind === 'None') continue;
      this.record({
        kind: 'Ended',
        terminal: number,
        run: terminal.running.value.run,
        end: { kind: 'Killed', detail: 'the server stopped before the command ended' },
        stopped: false,
        stdout: '',
        stderr: '',
        cwd: terminal.cwd,
        env: terminal.env,
      });
    }
  }

  /** Answers one request of a client. */
  async answer(request: client.TerminalRequest): Promise<Result<client.TerminalAnswer, client.ClientError>> {
    switch (request.kind) {
      case 'Log':
        return this.log(request.from, request.limit);
      case 'Open':
        return this.open(request.name);
      case 'Rename':
        return this.rename(request.terminal, request.name);
      case 'Close':
        return this.close(request.terminal);
      case 'Run':
        return this.run(request.terminal, request.command);
      case 'Wait':
        return this.wait(request.terminal, request.run);
      case 'Stop':
        return this.stop(request.terminal);
    }
  }

  private shell(): client.TerminalShell {
    return this.deps.refusal.kind === 'Some' ? { kind: 'Refused', reason: this.deps.refusal.value } : { kind: 'Allowed' };
  }

  private log(from: number, limit: number): Result<client.TerminalAnswer, client.ClientError> {
    if (!Number.isSafeInteger(from) || from < 0) return badRequest('"from" must be a whole number, 0 or more');
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > client.MAX_TERMINAL_PAGE) return badRequest(`"limit" must be a whole number from 1 to ${client.MAX_TERMINAL_PAGE}`);
    const events: client.TerminalEvent[] = [];
    if (from < this.nextSeq) {
      let size = 0;
      for (const stored of this.deps.store.readEvents(TERMINALS_LOG, from, Math.min(this.nextSeq, from + limit) - 1)) {
        if (events.length > 0 && size + stored.body.length > PAGE_CHARS) break;
        size += stored.body.length;
        events.push(parseStored(stored));
      }
    }
    return ok({ kind: 'Log', shell: this.shell(), events, end: this.nextSeq });
  }

  private refused(): Option<Refusal> {
    return this.deps.refusal.kind === 'Some' ? some(badRequest(`the terminals are off: ${this.deps.refusal.value}`)) : none;
  }

  private open(name: string): Result<client.TerminalAnswer, client.ClientError> {
    const refused = this.refused();
    if (refused.kind === 'Some') return refused.value;
    const named = checkName(name);
    if (!named.ok) return named;
    const open = [...this.terminals.values()].filter((terminal) => terminal.open).length;
    if (open >= client.MAX_OPEN_TERMINALS) return badRequest(`${client.MAX_OPEN_TERMINALS} terminals are open, as many as a session has; close one first`);
    const terminal = this.terminals.size + 1;
    this.record({ kind: 'Opened', terminal, name: named.value, cwd: this.deps.place().workingDirectory });
    return ok({ kind: 'Opened', terminal });
  }

  private find(number: number): Result<Terminal, client.ClientError> {
    const terminal = Number.isSafeInteger(number) ? this.terminals.get(number) : undefined;
    if (terminal === undefined) return notFound(`there is no terminal ${number}`);
    return ok(terminal);
  }

  private findOpen(number: number): Result<Terminal, client.ClientError> {
    const found = this.find(number);
    if (found.ok && !found.value.open) return badRequest(`terminal ${number} is closed`);
    return found;
  }

  private rename(number: number, name: string): Result<client.TerminalAnswer, client.ClientError> {
    const found = this.findOpen(number);
    if (!found.ok) return found;
    const named = checkName(name);
    if (!named.ok) return named;
    this.record({ kind: 'Renamed', terminal: number, name: named.value });
    return ok({ kind: 'Done' });
  }

  private close(number: number): Result<client.TerminalAnswer, client.ClientError> {
    const found = this.findOpen(number);
    if (!found.ok) return found;
    // A command that runs is stopped; its end is recorded when it comes, after the close.
    if (found.value.running.kind === 'Some') this.kill(found.value.running.value);
    this.record({ kind: 'Closed', terminal: number });
    return ok({ kind: 'Done' });
  }

  private stop(number: number): Result<client.TerminalAnswer, client.ClientError> {
    const found = this.findOpen(number);
    if (!found.ok) return found;
    if (found.value.running.kind === 'None') return badRequest(`nothing runs in terminal ${number}`);
    this.kill(found.value.running.value);
    return ok({ kind: 'Stopping' });
  }

  private kill(running: Running): void {
    running.stopped = true;
    this.deps.workspace.kill(running.execution, 'EndRealm');
  }

  private async wait(number: number, run: number): Promise<Result<client.TerminalAnswer, client.ClientError>> {
    const found = this.find(number);
    if (!found.ok) return found;
    const terminal = found.value;
    if (!Number.isSafeInteger(run) || run < 1 || run > terminal.runs) return notFound(`terminal ${number} has no run ${run}`);
    if (terminal.running.kind === 'Some' && terminal.running.value.run === run) {
      const key = `${number}:${run}`;
      await new Promise<void>((resolve) => this.waiting.set(key, [...(this.waiting.get(key) ?? []), resolve]));
    }
    return ok({ kind: 'Ended', run });
  }

  private run(number: number, command: string): Result<client.TerminalAnswer, client.ClientError> {
    const refused = this.refused();
    if (refused.kind === 'Some') return refused.value;
    const found = this.findOpen(number);
    if (!found.ok) return found;
    const terminal = found.value;
    if (terminal.running.kind === 'Some') return badRequest(`terminal ${number} runs a command; stop it or wait for it to end`);
    if (command.length > client.MAX_TERMINAL_COMMAND) return badRequest(`a command is at most ${client.MAX_TERMINAL_COMMAND} characters`);
    if (command.trim() === '') return badRequest('the command is empty');
    const run = terminal.runs + 1;
    // Recorded before it runs, so that no run is ever missing from the record.
    this.record({ kind: 'Started', terminal: number, run, command, cwd: terminal.cwd });
    const started = this.terminals.get(number)?.running;
    if (started === undefined || started.kind === 'None') throw new Error(`terminal ${number}: run ${run} was recorded and is not running`);
    void this.execute(number, started.value, command, terminal.cwd, terminal.env);
    return ok({ kind: 'Started', run });
  }

  /** Runs a command to its end and records the end. Never throws: whatever goes wrong is the run's end. */
  private async execute(number: number, running: Running, command: string, cwd: WorkspacePath, env: readonly client.TerminalVariable[]): Promise<void> {
    let ended: Extract<client.TerminalEventBody, { kind: 'Ended' }>;
    try {
      ended = await this.attempt(number, running, command, cwd, env);
    } catch (cause) {
      ended = { kind: 'Ended', terminal: number, run: running.run, end: { kind: 'Killed', detail: cause instanceof Error ? cause.message : 'the command could not be run' }, stopped: running.stopped, stdout: '', stderr: '', cwd, env };
    }
    this.record(ended);
  }

  private async attempt(number: number, running: Running, command: string, cwd: WorkspacePath, env: readonly client.TerminalVariable[]): Promise<Extract<client.TerminalEventBody, { kind: 'Ended' }>> {
    const kept = (end: ProcessEnd, stdout: string, stderr: string): Extract<client.TerminalEventBody, { kind: 'Ended' }> => ({ kind: 'Ended', terminal: number, run: running.run, end, stopped: running.stopped, stdout, stderr, cwd, env });
    const own = parseShell(command);
    if (!own.ok) return kept({ kind: 'Exited', code: 2 }, '', `sh: ${describeShellSyntaxError(own.error)}\n`);
    const marker = `fwa-terminal-${randomHex(16)}`;
    const exported = env.filter((variable) => VARIABLE_NAME.test(variable.name) && variable.name !== 'PWD').map((variable) => `${variable.name}=${quote(variable.value)}`);
    const head = exported.length === 0 ? '' : `export ${exported.join(' ')}\n`;
    const tail = `\nprintf '\\n%s %s\\n' '${marker}' "$?"\npwd\nenv\n`;
    const script = `${head}${command}${tail}`;
    // The wrapper must not change what the command is: the whole is the command's steps between those of the wrapper.
    const whole = parseShell(script);
    if (!whole.ok || whole.value.steps.length !== own.value.steps.length + (exported.length === 0 ? 0 : 1) + 3) {
      return kept({ kind: 'Exited', code: 2 }, '', 'sh: the command does not end where it seems to (an open quote, a here-document or a trailing backslash); finish it and run it again\n');
    }
    const place = this.deps.place();
    const { workspace } = this.deps;
    const result: ProcessResult = await workspace.exec(
      {
        execution: running.execution,
        layer: place.layer,
        cwd,
        program: { kind: 'Shell', command: script },
        limits: { ...place.limits, outputBytes: count(place.limits.outputBytes + STATE_RESERVE_BYTES) },
        seed: { time: this.deps.now(), random: Math.random() },
        access: place.access,
      },
      // The shell calls no tools; a call that came anyway is refused, never run for the user.
      (call) => workspace.hostReturn(running.execution, call.index, call.index, { kind: 'Failed', content: textPayload('a terminal command cannot call tools') }),
    );
    const at = lastIndexOf(result.stdout, encoder.encode(`\n${marker} `));
    const stdout = at < 0 ? result.stdout : result.stdout.subarray(0, at);
    const cap = place.limits.outputBytes;
    const over = stdout.length + result.stderr.length > cap;
    const keptOut = stdout.subarray(0, Math.min(stdout.length, cap));
    const keptErr = result.stderr.subarray(0, Math.max(0, cap - keptOut.length));
    const out = decoder.decode(keptOut);
    const errText = decoder.decode(keptErr);
    if (over) return kept({ kind: 'LimitExceeded', limit: 'Output' }, out, errText);
    if (at < 0 || result.end.kind !== 'Exited') return kept(result.end, out, errText);
    const state = readState(decoder.decode(result.stdout.subarray(at + 1)));
    if (state.kind === 'None') return kept(result.end, out, errText);
    return { kind: 'Ended', terminal: number, run: running.run, end: { kind: 'Exited', code: state.value.status }, stopped: running.stopped, stdout: out, stderr: errText, cwd: state.value.cwd, env: state.value.env };
  }

  /** Appends one event to the log and folds it. */
  private record(body: client.TerminalEventBody): void {
    const event: client.TerminalEvent = { seq: this.nextSeq, at: this.deps.now(), by: 'User', body };
    const stored: StoredEvent = { seq: event.seq, at: event.at, kind: body.kind, version: EVENT_VERSION, body: client.terminalEvent.encode(event) };
    this.deps.store.transaction(() => this.deps.store.appendEvents(TERMINALS_LOG, [stored]));
    this.nextSeq += 1;
    this.fold(event);
    if (body.kind === 'Ended') {
      const key = `${body.terminal}:${body.run}`;
      const waiters = this.waiting.get(key) ?? [];
      this.waiting.delete(key);
      for (const resolve of waiters) resolve();
    }
  }

  private fold(event: client.TerminalEvent): void {
    const body = event.body;
    if (body.kind === 'Opened') {
      if (this.terminals.has(body.terminal)) throw new Error(`log of ${TERMINALS_LOG}: terminal ${body.terminal} is opened twice`);
      this.terminals.set(body.terminal, { name: body.name, open: true, cwd: body.cwd, env: [], runs: 0, running: none });
      return;
    }
    const terminal = this.terminals.get(body.terminal);
    if (terminal === undefined) throw new Error(`log of ${TERMINALS_LOG}: event ${event.seq} names terminal ${body.terminal}, which was never opened`);
    switch (body.kind) {
      case 'Renamed':
        terminal.name = body.name;
        return;
      case 'Closed':
        terminal.open = false;
        return;
      case 'Started':
        terminal.runs = body.run;
        terminal.running = some({ run: body.run, execution: executionId(this.nonce, body.terminal, body.run), stopped: false });
        return;
      case 'Ended':
        terminal.cwd = body.cwd;
        terminal.env = body.env;
        terminal.running = none;
        return;
    }
  }
}

function parseStored(stored: StoredEvent): client.TerminalEvent {
  if (stored.version !== EVENT_VERSION) throw new Error(`log of ${TERMINALS_LOG}: event ${stored.seq} is of version ${stored.version}, and this build reads ${EVENT_VERSION}`);
  const parsed = parseJson(client.terminalEvent, stored.body);
  if (!parsed.ok) throw new Error(`log of ${TERMINALS_LOG}: event ${stored.seq} does not parse at ${parsed.error.path}: expected ${parsed.error.expected}`);
  return parsed.value;
}

/** A terminal's name: not empty, on one line, and at most `MAX_TERMINAL_NAME` long. */
function checkName(name: string): Result<string, client.ClientError> {
  const trimmed = name.trim();
  if (trimmed === '') return badRequest('a terminal needs a name');
  if (trimmed.length > client.MAX_TERMINAL_NAME) return badRequest(`a terminal's name is at most ${client.MAX_TERMINAL_NAME} characters`);
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return badRequest("a terminal's name is one line of text, with no control characters");
  return ok(trimmed);
}
