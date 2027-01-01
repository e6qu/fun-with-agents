// `fwa import`, `fwa diff`, `fwa export`, `fwa turns` and `fwa rewind`
// (30.1, 30.4): a local checkout of a directory into a session, what the
// session changed in it, and going back to an earlier turn. Only this process
// reads or writes the user's directory, on the user's command; the agent
// never does.

import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import process from 'node:process';
import { err, ok, statLine, statSummary } from '@fwa/core';
import type { FileChange, Option, Result } from '@fwa/core';
import { MAIN_AGENT } from '@fwa/runtime';
import type { TurnView } from '@fwa/runtime';
import { piSessionText } from '../interop/pi/pi-session.ts';
import { exportConversation, exportGuard, exportPatch, exportTo } from '../project/export.ts';
import { publishDiff } from '../project/stream-patch.ts';
import { hiddenPatterns, importSource, scanDirectory } from '../project/scan.ts';
import type { NodeSession } from '../session/open-session.ts';

/** What one of these commands was asked to do, its arguments checked. */
export type ProjectCommand =
  | { readonly kind: 'Import'; readonly from: string }
  | { readonly kind: 'Diff'; readonly stat: boolean }
  | { readonly kind: 'ExportPatch'; readonly file: string }
  | { readonly kind: 'ExportTo'; readonly directory: string }
  /** The main agent's conversation as a pi session file (29.5): `session` is the session's directory, which names it. */
  | { readonly kind: 'ExportPiSession'; readonly file: string; readonly session: string }
  | { readonly kind: 'Turns'; readonly turn: Option<number> }
  | { readonly kind: 'Rewind'; readonly turn: number };

function stdout(piece: Uint8Array): Promise<void> {
  return new Promise((resolve, reject) => {
    process.stdout.write(piece, error => error ? reject(error) : resolve());
  });
}

function failed(reason: string): number {
  process.stderr.write(`fwa: ${reason}\n`);
  return 1;
}

function describeChanges(changes: readonly FileChange[]): string {
  const files = changes.filter((change) => change.kind === 'Added' || change.kind === 'Modified' || change.kind === 'Removed');
  if (files.length === 0) return 'no files changed';
  const count = (kind: FileChange['kind']): number => files.filter((change) => change.kind === kind).length;
  return `${files.length} file${files.length === 1 ? '' : 's'} changed (${count('Added')} added, ${count('Modified')} modified, ${count('Removed')} removed)`;
}

/** A size as a person reads it: bytes below a KiB, then KiB, MiB and GiB to one decimal place. */
export function describeBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KiB', 'MiB', 'GiB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(1)} ${units[unit] ?? 'GiB'}`;
}

/** A turn's snapshot as `fwa turns` shows it (6.3, 30.4). */
function describeSnapshot(view: TurnView): string {
  switch (view.snapshot.kind) {
    case 'None':
      return 'no snapshot';
    case 'Held':
      return `snapshot ${describeBytes(view.snapshot.bytes)}`;
    case 'Compacted':
      return 'compacted';
    case 'Merged':
      return 'merged';
    case 'Gone':
      return 'gone';
  }
}

function describeTurn(view: TurnView): string {
  const opening = view.opening.replace(/\s+/g, ' ').trim();
  const said = opening.length > 60 ? `${opening.slice(0, 59)}…` : opening;
  const through = view.through > view.turn ? ` (with turns to ${view.through})` : '';
  const changes = view.changes.ok ? `${describeChanges(view.changes.value)}${through}` : `changes not known: ${view.changes.error}`;
  return `${view.turn}\t${view.state === 'Undone' ? 'undone' : 'kept'}\t${new Date(view.at).toISOString()}\t${describeSnapshot(view)}\t${changes}\t${said}`;
}

/**
 * Imports `from` into a session that is open and at rest (30.1). `note` is
 * told each file left out; the result is the line that says what was imported.
 * `fwa import` and `fwa mcp serve --project` both import through this.
 */
export async function importDirectory(opened: NodeSession, from: string, note: (line: string) => void): Promise<Result<string, string>> {
  const scanned = scanDirectory(from, opened.config.project.import, hiddenPatterns(opened.config.project.protectedPaths));
  if (!scanned.ok) return err(`nothing was imported: ${scanned.error}`);
  const { root, digest, skipped, hidden } = scanned.value;
  for (const left of skipped) note(`# left out: ${left}`);
  for (const left of hidden) note(`# left out, hidden by project.protectedPaths: ${left}`);
  const imported = await opened.session.project.importFiles(importSource(scanned.value));
  if (!imported.ok) return err(imported.error);
  return ok(`imported ${imported.value.files} files (${imported.value.bytes} bytes) from ${root} into ${opened.config.workingDirectory}; sha256 of the list of files ${digest}`);
}

/** Runs one of the commands on a session that is open and at rest. Returns the exit code. */
export async function projectCommand(opened: NodeSession, command: ProjectCommand, directory: string, staging?: string): Promise<number> {
  const project = opened.session.project;
  // A move a crash cut short is finished before anything is read or moved (K2).
  await opened.session.settled();
  switch (command.kind) {
    case 'Import': {
      const imported = await importDirectory(opened, command.from, (line) => process.stderr.write(`${line}\n`));
      if (!imported.ok) return failed(imported.error);
      process.stdout.write(`${imported.value}\n`);
      return 0;
    }
    case 'Diff': {
      const base = project.importBase();
      if (!base.ok) return failed(base.error);
      if (!command.stat) {
        const result = await publishDiff(project, directory, base.value.layer, base.value.move.sealed, stdout);
        return result.ok ? 0 : failed(result.error);
      }
      let files = 0;
      let added = 0;
      let removed = 0;
      const rows: string[] = [];
      const stat = await project.review(base.value.layer, base.value.move.sealed, {
        select: path => project.hidden(path) ? undefined : 0,
        accept: (file, { counts }) => {
          files++;
          if (counts.kind === 'Text') {
            added += counts.added;
            removed += counts.removed;
          }
          rows.push(statLine(file.path, counts));
        },
      });
      if (!stat.ok) return failed(stat.error);
      process.stdout.write(rows.join('') + statSummary(files, added, removed));
      return 0;
    }
    case 'ExportPatch': {
      const written = await exportPatch(project, command.file, exportGuard(opened.config.project.protectedPaths), staging);
      if (!written.ok) return failed(written.error);
      for (const left of written.value.hidden) process.stderr.write(`# left out, hidden by project.protectedPaths: ${left}\n`);
      for (const left of written.value.leftOut) process.stderr.write(`# left out, not written: ${left}\n`);
      process.stdout.write(`wrote the changes to ${written.value.files} files to ${command.file}\n`);
      return 0;
    }
    case 'ExportTo': {
      const written = await exportTo(project, command.directory, opened.config.project.import, exportGuard(opened.config.project.protectedPaths));
      if (!written.ok) return failed(written.error);
      for (const left of written.value.hidden) process.stderr.write(`# left out, hidden by project.protectedPaths: ${left}\n`);
      for (const left of written.value.leftOut) process.stderr.write(`# left out, not written: ${left}\n`);
      process.stdout.write(`wrote the changes to ${written.value.files} files into ${command.directory}\n`);
      return 0;
    }
    case 'ExportPiSession': {
      // pi names a session by a UUID: this one is made from the session's directory, so that exporting the same
      // session again names it the same, and pi takes the second file for the same session.
      const hash = createHash('sha256').update(resolve(command.session)).digest('hex');
      const id = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-${((Number.parseInt(hash.slice(16, 17), 16) & 3) | 8).toString(16)}${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
      // pi works in the directory it is started in: the user's project, which this process runs in, and not the sandbox's.
      const text = piSessionText(id, process.cwd(), opened.session.read(MAIN_AGENT, 0, Number.MAX_SAFE_INTEGER));
      // Written whole or not at all, like a patch.
      const written = await exportConversation(command.file, text, staging);
      if (!written.ok) return failed(written.error);
      process.stdout.write(`wrote the conversation as a pi session to ${command.file}\n`);
      return 0;
    }
    case 'Turns': {
      if (command.turn.kind === 'Some') {
        const span = await project.turnComparison(command.turn.value);
        if (!span.ok) return failed(span.error);
        const result = await publishDiff(project, directory, span.value.layer, span.value.against, stdout);
        return result.ok ? 0 : failed(result.error);
      }
      const turns = await project.turns();
      if (turns.length === 0) process.stderr.write('# no turn was recorded\n');
      for (const view of turns) process.stdout.write(`${describeTurn(view)}\n`);
      // Each size is what a snapshot holds beyond those before it, so together they are what the snapshots hold.
      const held = turns.flatMap((view) => (view.snapshot.kind === 'Held' ? [view.snapshot.bytes] : []));
      if (turns.length > 0) {
        const total = held.reduce((sum, bytes) => sum + bytes, 0);
        process.stdout.write(`# ${held.length} snapshot${held.length === 1 ? '' : 's'} held, ${describeBytes(total)} in all\n`);
      }
      return 0;
    }
    case 'Rewind': {
      const rewound = await project.rewind(command.turn);
      if (!rewound.ok) return failed(rewound.error);
      process.stdout.write(`rewound to the start of turn ${command.turn}: its files are as they were then, and the conversation from it on is undone\n`);
      return 0;
    }
  }
}
