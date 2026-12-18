// `fwa sessions list` and `fwa sessions fork` (30.6): the sessions of a
// directory of sessions, each the directory of its name that `--session <name>`
// works on, and a copy of one that goes on apart from it.
//
// A fork copies the session's databases whole: its log, its workspace with
// every layer and turn snapshot, and its project memory. So the fork's turns
// are the source's, `fwa turns` lists them in both, and `fwa rewind` in either
// goes back within its own copy (30.4). What is a process's and not the
// session's is not copied: the lock, and the signal files.
//
// Node only: the Deno launcher grants one session directory, and a fork needs two.

import { existsSync, lstatSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import type { AgentEvent } from '@fwa/core';
import { MAIN_AGENT } from '@fwa/runtime';
import { sessionNameProblem } from './cli-main.ts';
import { INTEROP_USAGE, parsedArguments } from './usage.ts';
import { readSessionStore, sessionReading } from '../session/read-session.ts';
import { readSqliteStore } from '../session/sqlite-store.ts';
import { hasSession, sessionNames } from '../session/session-directories.ts';
import { readServedRole, saveMetadata } from '../session/session-metadata.ts';
import { readSelection, saveSelection } from '../session/local-selection.ts';
import { holdSessionDirectory } from '../session/session-lock.ts';
import { processLockHeld } from '../sandbox/process-lock.ts';

/** The databases a session keeps, by path inside its directory. Each is copied by SQLite, so a copy is never half a write. */
const DATABASES = ['session.sqlite', join('workspace', 'workspace.sqlite'), 'facts.sqlite'];

/** The key under which a session made in a named sandbox records it (`open-session.ts`). */
const SANDBOX_KEY = 'sandbox';

type SessionsLine =
  | { readonly kind: 'List'; readonly directory: string }
  | { readonly kind: 'Fork'; readonly directory: string; readonly from: string; readonly to: string };

function parseLine(args: readonly string[]): { readonly kind: 'Help' } | { readonly kind: 'Wrong'; readonly reason: string } | { readonly kind: 'Line'; readonly line: SessionsLine } {
  const parsed = parsedArguments(() => parseArgs({ args: [...args], allowPositionals: true, options: { help: { type: 'boolean', short: 'h' }, dir: { type: 'string' } } }));
  if (!parsed.ok) return { kind: 'Wrong', reason: parsed.error };
  const { values, positionals } = parsed.value;
  const [command, ...rest] = positionals;
  if (values.help === true || command === 'help') return { kind: 'Help' };
  if (values.dir === undefined) return { kind: 'Wrong', reason: '`sessions` needs --dir <directory of sessions>' };
  if (command === 'list') {
    if (rest.length > 0) return { kind: 'Wrong', reason: `\`sessions list\` takes no arguments; it was given "${rest.join(' ')}"` };
    return { kind: 'Line', line: { kind: 'List', directory: values.dir } };
  }
  if (command === 'fork') {
    const [from, to, ...more] = rest;
    if (from === undefined || to === undefined || more.length > 0) return { kind: 'Wrong', reason: '`sessions fork` takes two arguments: the session to fork, and the name of the new one' };
    for (const name of [from, to]) {
      const problem = sessionNameProblem(name);
      if (problem.kind === 'Some') return { kind: 'Wrong', reason: problem.value };
    }
    if (from === to) return { kind: 'Wrong', reason: 'a session cannot be forked into itself' };
    return { kind: 'Line', line: { kind: 'Fork', directory: values.dir, from, to } };
  }
  return { kind: 'Wrong', reason: command === undefined ? 'it needs the command: list or fork' : `there is no command "sessions ${command}"` };
}

/**
 * Whether an agent's log ends at rest: it has not begun, or no message came after its last stop. What follows a stop
 * without a message (a switch of model, a hook told that the turn ended) is not a turn.
 */
function atRest(events: readonly AgentEvent[]): boolean {
  const stopped = events.findLastIndex((event) => event.kind === 'stopped');
  if (stopped < 0) return events.length === 0 || !events.some((event) => event.kind === 'user_message' || event.kind === 'model_call');
  return !events.slice(stopped + 1).some((event) => event.kind === 'user_message');
}

function listSessions(directory: string): number {
  if (!existsSync(directory)) throw new Error(`there is no directory ${directory}`);
  const names = sessionNames(directory);
  if (names.length === 0) process.stderr.write(`# ${directory} holds no session\n`);
  let status = 0;
  for (const name of names) {
    try {
      const here = join(directory, name);
      const open = processLockHeld(join(here, 'session.lock'));
      // Closed after it is read: a directory may hold many sessions, and each store would otherwise stay open until collected.
      const events = readSqliteStore(join(here, 'session.sqlite'), (store) => sessionReading(store).events(MAIN_AGENT));
      const last = events.at(-1);
      const when = last === undefined ? 'no events' : `last event ${new Date(last.at).toISOString()} ${last.kind}`;
      process.stdout.write(`${name}\t${open ? 'open' : 'closed'}\t${atRest(events) ? 'at rest' : 'mid-turn'}\t${when}\n`);
    } catch (cause) {
      // Keep other sessions visible, but signal a partial listing to scripts.
      process.stderr.write(`fwa sessions: cannot list "${name}": ${cause instanceof Error ? cause.message : String(cause)}\n`);
      status = 1;
    }
  }
  return status;
}

function forkSession(directory: string, from: string, to: string): number {
  const source = join(directory, from);
  const target = join(directory, to);
  if (!existsSync(directory) || !hasSession(directory, from)) throw new Error(`there is no session "${from}" in ${directory}`);
  if (existsSync(target)) throw new Error(`${target} exists already: the fork needs a name no session has`);
  // Neither may be opened while the copy is made: the source would change under it, and the new one would be half there.
  holdSessionDirectory(source);
  const reading = readSessionStore(source);
  const running = reading.agents().filter((agent) => !atRest(reading.events(agent)));
  if (running.length > 0) {
    throw new Error(`session "${from}" was running a turn when it was last open (${running.join(', ')}); open it so that the turn ends, then fork it`);
  }
  const placed = new DatabaseSync(join(source, 'session.sqlite'), { readOnly: true });
  try {
    const sandbox = placed.prepare('SELECT 1 FROM kv WHERE key = ?').all(SANDBOX_KEY);
    // Its workspace is the named sandbox's, shared and not in the session's directory: there is nothing here to copy.
    if (sandbox.length > 0) throw new Error(`session "${from}" was made in a named sandbox, whose workspace is shared and is not in its directory; it cannot be forked`);
    // A message waiting for an agent would start a turn in both: the fork is of a session with nothing pending.
    if (placed.prepare('SELECT 1 FROM mailbox LIMIT 1').all().length > 0) throw new Error(`session "${from}" has messages waiting for its agents; open it so that they are taken, then fork it`);
  } finally {
    placed.close();
  }
  const workspace = lstatSync(join(source, 'workspace'), { throwIfNoEntry: false });
  if (workspace && !workspace.isDirectory()) throw new Error('Invalid workspace directory');
  const selection = readSelection(source);
  const servedRole = readServedRole(source);
  // Claim the name exclusively before the cleanup block. A concurrent fork
  // must never copy into or remove a directory another process created.
  mkdirSync(target, { mode: 0o700 });
  holdSessionDirectory(target);
  try {
    mkdirSync(join(target, 'workspace'), { mode: 0o700 });
    if (selection) saveSelection(target, selection);
    if (servedRole) saveMetadata(target, 'mcp-serve-role', servedRole);
    for (const database of DATABASES) {
      const file = join(source, database);
      const entry = lstatSync(file, { throwIfNoEntry: false });
      if (!entry) continue;
      if (!entry.isFile()) throw new Error(`Invalid database file: ${file}`);
      const copying = new DatabaseSync(file, { readOnly: true });
      try {
        // A consistent copy, write-ahead log included, of a database no other process has open.
        copying.prepare('VACUUM INTO ?').run(join(target, database));
      } finally {
        copying.close();
      }
    }
  } catch (cause) {
    // Half a fork is no session: what was made goes, and the name is free again.
    rmSync(target, { recursive: true, force: true });
    throw cause;
  }
  const copied = DATABASES.filter((database) => existsSync(join(target, database)));
  process.stdout.write(`forked session "${from}" into "${to}" (${copied.length} databases, ${copied.reduce((bytes, database) => bytes + statSync(join(target, database)).size, 0)} bytes)\n`);
  return 0;
}

/** Runs `fwa sessions` with the arguments after its name. Returns the exit code. */
export function sessionsCommand(args: readonly string[]): number {
  const parsed = parseLine(args);
  if (parsed.kind === 'Help') {
    process.stdout.write(`${INTEROP_USAGE}\n`);
    return 0;
  }
  if (parsed.kind === 'Wrong') {
    process.stderr.write(`fwa sessions: ${parsed.reason}\n\n${INTEROP_USAGE}\n`);
    return 2;
  }
  const { line } = parsed;
  return line.kind === 'List' ? listSessions(line.directory) : forkSession(line.directory, line.from, line.to);
}
