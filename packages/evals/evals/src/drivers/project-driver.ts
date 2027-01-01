// Opens a session in its own process, imports a directory into it or rewinds
// it to a turn (design 30.1, 30.4), and kills that process, with SIGKILL, at a
// chosen step of the move. Killing is the only way a test stops a component
// (design 13).
//
// usage: node project-driver.ts <directory> <config file> <script file> import <host directory> <die-at>
//        node project-driver.ts <directory> <config file> <script file> rewind <turn> <die-at>
//
// The steps are the workspace requests the move makes, each printed before it
// is sent and after it is answered, with how many of its kind came before:
// `before:Snapshot:1`, `after:Snapshot:1`, `after:Write:3`, and so on; and
// `workspace_moved` once the main agent has taken the move.

import { readFileSync } from 'node:fs';
import process from 'node:process';
import { none, some } from '@fwa/core';
import type { FsReply, FsRequest } from '@fwa/core';
import { exportGuard, exportTo, hiddenPatterns, openNodeSession, readListed, scanDirectory, silentTelemetry } from '@fwa/host-node';
import { hostUnderTest, projectCommand } from '@fwa/host-node/testing';
import { MAIN_AGENT } from '@fwa/runtime';
import { isScript, scriptedProvider } from '../scripted/scripted.ts';

const [directory, configFile, scriptFile, action, argument, dieAt] = process.argv.slice(2);
if (directory === undefined || configFile === undefined || scriptFile === undefined || argument === undefined || dieAt === undefined || (action !== 'import' && action !== 'rewind' && action !== 'export' && action !== 'print')) {
  throw new Error('usage: project-driver <directory> <config file> <script file> import|export <host directory>|rewind <turn>|print diff|turn <die-at>');
}
const script: unknown = JSON.parse(readFileSync(scriptFile, 'utf8'));
if (!isScript(script)) throw new Error('the script file does not hold a list of replies');

function reached(label: string): void {
  process.stdout.write(`${label}\n`);
  if (label === dieAt) process.kill(process.pid, 'SIGKILL');
}

let moving = false;
const opened = await openNodeSession({
  host: hostUnderTest(),
  directory,
  session: 'test',
  configText: readFileSync(configFile, 'utf8'),
  environment: {},
  fetch: async () => {
    throw new Error('offline');
  },
  providers: [scriptedProvider('anthropic', script).provider],
  evaluation: none,
  telemetry: silentTelemetry,
  notify: (notice) => {
    if (moving && notice.kind === 'Event' && notice.actor === MAIN_AGENT && notice.event.kind === 'workspace_moved') reached('workspace_moved');
  },
});

// Exercise the real CLI sink with the launcher's restricted permissions.
if (action === 'print') {
  const result = await projectCommand(opened, argument === 'diff'
    ? { kind: 'Diff', stat: false }
    : { kind: 'Turns', turn: some(1) }, directory);
  await opened.workspace.terminate();
  process.exit(result);
}

// The session's workspace is the one the move asks: each request it makes is a step to die at. Only a test does this.
const workspace = opened.workspace;
const ask = workspace.fs.bind(workspace);
const counts = new Map<string, number>();
Object.defineProperty(workspace, 'fs', {
  value: async (request: FsRequest): Promise<FsReply> => {
    if (!moving) return ask(request);
    const count = (counts.get(request.kind) ?? 0) + 1;
    counts.set(request.kind, count);
    reached(`before:${request.kind}:${count}`);
    const reply = await ask(request);
    reached(`after:${request.kind}:${count}`);
    return reply;
  },
});

await opened.session.settled();
moving = true;
if (action === 'import') {
  const scan = scanDirectory(argument, opened.config.project.import, hiddenPatterns(opened.config.project.protectedPaths));
  if (!scan.ok) throw new Error(scan.error);
  const { root } = scan.value;
  const imported = await opened.session.project.importFiles({ ...scan.value, source: root, read: async (path) => {
    if (dieAt === 'after:Rewind:1' && path === scan.value.entries[1]?.path) throw new Error('interrupted copy');
    return readListed(root, path);
  } });
  if (!imported.ok) throw new Error(imported.error);
} else if (action === 'export') {
  const project = opened.session.project;
  const record = project.recordExportScratch.bind(project);
  let files = 0;
  project.recordExportScratch = (root, value) => {
    record(root, value);
    if (value) reached(`export:staging:${++files}`);
  };
  const result = await exportTo(project, argument, opened.config.project.import, exportGuard(opened.config.project.protectedPaths));
  if (!result.ok) throw new Error(result.error);
} else {
  const rewound = await opened.session.project.rewind(Number(argument));
  if (!rewound.ok) throw new Error(rewound.error);
}
reached('done');
