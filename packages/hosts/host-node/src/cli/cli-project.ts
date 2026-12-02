// `fwa import`, `fwa diff`, `fwa export`, `fwa turns` and `fwa rewind`
// (30.1, 30.4): a local checkout of a directory into a session, what the
// session changed in it, and going back to an earlier turn. Only this process
// reads or writes the user's directory, on the user's command; the agent
// never does.

import { createHash } from 'node:crypto';
import { renameSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';
import { textOf, unifiedHunks } from '@fwa/core';
import type { FileChange, Option } from '@fwa/core';
import { MAIN_AGENT } from '@fwa/runtime';
import type { FilePair, TurnView } from '@fwa/runtime';
import { piSessionText } from '../interop/pi/pi-session.ts';
import { exportPatch, exportTo } from '../project/export.ts';
import { readListed, scanDirectory } from '../project/scan.ts';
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

function failed(reason: string): number {
  process.stderr.write(`fwa: ${reason}\n`);
  return 1;
}

/** Lines added and removed in one file, as `git diff --stat` counts them; none for a binary file. */
function counted(pair: FilePair): { readonly added: number; readonly removed: number } | undefined {
  const before = pair.before.kind === 'Some' ? textOf(pair.before.value) : '';
  const after = pair.after.kind === 'Some' ? textOf(pair.after.value) : '';
  if (before === undefined || after === undefined) return undefined;
  let added = 0;
  let removed = 0;
  for (const line of unifiedHunks(before, after).split('\n')) {
    if (line.startsWith('+')) added++;
    else if (line.startsWith('-')) removed++;
  }
  return { added, removed };
}

function describeChanges(changes: readonly FileChange[]): string {
  const files = changes.filter((change) => change.kind === 'Added' || change.kind === 'Modified' || change.kind === 'Removed');
  if (files.length === 0) return 'no files changed';
  const count = (kind: FileChange['kind']): number => files.filter((change) => change.kind === kind).length;
  return `${files.length} file${files.length === 1 ? '' : 's'} changed (${count('Added')} added, ${count('Modified')} modified, ${count('Removed')} removed)`;
}

function describeTurn(view: TurnView): string {
  const opening = view.opening.replace(/\s+/g, ' ').trim();
  const said = opening.length > 60 ? `${opening.slice(0, 59)}…` : opening;
  const changes = view.changes.ok ? describeChanges(view.changes.value) : `changes not known: ${view.changes.error}`;
  return `${view.turn}\t${view.state === 'Undone' ? 'undone' : 'kept'}\t${new Date(view.at).toISOString()}\t${changes}\t${said}`;
}

/** Runs one of the commands on a session that is open and at rest. Returns the exit code. */
export async function projectCommand(opened: NodeSession, command: ProjectCommand): Promise<number> {
  const project = opened.session.project;
  // A move a crash cut short is finished before anything is read or moved (K2).
  await opened.session.settled();
  switch (command.kind) {
    case 'Import': {
      const scanned = scanDirectory(command.from, opened.config.project.import);
      if (!scanned.ok) return failed(`nothing was imported: ${scanned.error}`);
      const { root, entries, digest, bytes, skipped } = scanned.value;
      for (const left of skipped) process.stderr.write(`# left out: ${left}\n`);
      const imported = await project.importFiles({ source: root, entries, digest, bytes, read: async (path) => readListed(root, path) });
      if (!imported.ok) return failed(imported.error);
      process.stdout.write(`imported ${imported.value.files} files (${imported.value.bytes} bytes) from ${root} into ${opened.config.workingDirectory}; sha256 of the list of files ${digest}\n`);
      return 0;
    }
    case 'Diff': {
      const base = project.importBase();
      if (!base.ok) return failed(base.error);
      if (!command.stat) {
        const diff = await project.unified(base.value.layer, base.value.move.sealed);
        if (!diff.ok) return failed(diff.error);
        process.stdout.write(diff.value);
        return 0;
      }
      let files = 0;
      let added = 0;
      let removed = 0;
      const stat = await project.eachPair(base.value.layer, base.value.move.sealed, (pair) => {
        files++;
        const lines = counted(pair);
        if (lines === undefined) {
          process.stdout.write(` ${pair.path} | Bin\n`);
          return;
        }
        added += lines.added;
        removed += lines.removed;
        process.stdout.write(` ${pair.path} | ${lines.added + lines.removed} ${'+'.repeat(Math.min(lines.added, 40))}${'-'.repeat(Math.min(lines.removed, 40))}\n`);
      });
      if (!stat.ok) return failed(stat.error);
      process.stdout.write(` ${files} file${files === 1 ? '' : 's'} changed, ${added} insertion${added === 1 ? '' : 's'}(+), ${removed} deletion${removed === 1 ? '' : 's'}(-)\n`);
      return 0;
    }
    case 'ExportPatch': {
      const written = await exportPatch(project, command.file);
      if (!written.ok) return failed(written.error);
      process.stdout.write(`wrote the changes to ${written.value} files to ${command.file}\n`);
      return 0;
    }
    case 'ExportTo': {
      const written = await exportTo(project, command.directory, opened.config.project.import);
      if (!written.ok) return failed(written.error);
      process.stdout.write(`wrote the changes to ${written.value} files into ${command.directory}\n`);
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
      writeFileSync(`${command.file}.tmp`, text);
      renameSync(`${command.file}.tmp`, command.file);
      process.stdout.write(`wrote the conversation as a pi session to ${command.file}\n`);
      return 0;
    }
    case 'Turns': {
      if (command.turn.kind === 'Some') {
        const diff = await project.turnDiff(command.turn.value);
        if (!diff.ok) return failed(diff.error);
        process.stdout.write(diff.value);
        return 0;
      }
      const turns = await project.turns();
      if (turns.length === 0) process.stderr.write('# no turn was recorded with a snapshot; with project.turnSnapshots "On", each turn is, and can be rewound to\n');
      for (const view of turns) process.stdout.write(`${describeTurn(view)}\n`);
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
