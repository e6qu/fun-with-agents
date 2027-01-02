// The scenarios of sessions allocated to one named sandbox (section 28), each
// run in a process of its own by `test/sandbox-shared.test.ts`: on Deno with
// the permissions an agent in a sandbox is given and the sandbox's socket,
// which a test process cannot be given in advance. Each scenario asserts what
// it shows; a failure ends the process with the reason.
//
// usage: node sandbox-driver.ts <scenario> <root directory>
// The sandboxes are in <root>/sandboxes; the sessions in directories beside it.

import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { WorkspacePath, none, some, textPayload, utf8Decode } from '@fwa/core';
import type { AgentEvent, ModelRequest, Signal, SignalQuery } from '@fwa/core';
import { hiddenPatterns, openNodeSession, openNodeSessionInSandbox, readListed as readListedFile, readListedPieces, readSignalDirectory, scanDirectory, silentTelemetry } from '@fwa/host-node';
import type { NodeSession } from '@fwa/host-node';
import { makeSandbox, sandboxPaths, sandboxSettingsOf, sandboxStatus, startSandbox } from '@fwa/host-node/sandbox';
import type { NamedSandbox } from '@fwa/host-node/sandbox';
import { parseSessionConfig } from '@fwa/host-node/assemble';
import { hostUnderTest, letGoOfSessionDirectory } from '@fwa/host-node/testing';
import { MAIN_AGENT } from '@fwa/runtime';
import type { ModelProvider } from '@fwa/ports';
import { DEFAULT_EXAMPLE, exampleConfig } from '../fixtures/config.ts';
import { call, reply, respondingProvider, say, scriptedProvider } from '../scripted/scripted.ts';
import type { ScriptedReply } from '../scripted/scripted.ts';

const [scenario, rootArgument] = process.argv.slice(2);
if (scenario === undefined || rootArgument === undefined) throw new Error('usage: sandbox-driver <scenario> <root directory>');
const root: string = rootArgument;

const host = hostUnderTest();

const offline: typeof fetch = async () => {
  throw new Error('this driver must not reach the network');
};

function text(bytes: Uint8Array): string {
  const decoded = utf8Decode(bytes);
  return decoded.kind === 'Text' ? decoded.text : '<binary>';
}

function log(opened: NodeSession): readonly AgentEvent[] {
  return opened.session.read(MAIN_AGENT, 0, Number.MAX_SAFE_INTEGER);
}

async function readFile(opened: NodeSession, path: string): Promise<string> {
  const parsed = WorkspacePath.parse(path);
  if (!parsed.ok) throw new Error('bad path');
  const reply = await opened.workspace.fs({ kind: 'Read', layer: opened.session.stateOf(MAIN_AGENT).layer, path: parsed.value, range: { kind: 'Whole' } });
  if (reply.kind !== 'ReadDone') throw new Error(`could not read ${path}: ${reply.kind === 'FsFailed' ? reply.error.kind : reply.kind}`);
  return text(reply.content.bytes);
}

/** The tool results in a request, as text, in order. */
function toolResults(items: ModelRequest['items']): string[] {
  const out: string[] = [];
  for (const item of items) if (item.kind === 'ToolResults') for (const result of item.results) out.push(`${result.status}: ${text(result.content.bytes)}`);
  return out;
}

const config = exampleConfig({ ...DEFAULT_EXAMPLE, memory: 'NoMemory' });

const started: ChildProcess[] = [];
// The sandboxes this driver started end with it, however it ends.
process.on('exit', () => {
  for (const child of started) child.kill('SIGKILL');
});
// A test that gives up on this process ends it with SIGTERM, which would otherwise end it without 'exit'.
process.on('SIGTERM', () => process.exit(143));

/** A new directory of its own under the driver's root. */
function place(label: string): string {
  return mkdtempSync(join(root, `${label}-`));
}

/** A named sandbox made with `configText`'s settings, its process started and attached to this test. */
async function namedSandbox(name: string, configText: string = config): Promise<{ readonly sandbox: NamedSandbox; readonly process: () => ChildProcess; readonly restart: () => Promise<void> }> {
  const sandbox = { sandboxes: join(root, 'sandboxes'), name };
  const parsed = parseSessionConfig(configText);
  makeSandbox(sandbox, sandboxSettingsOf(parsed), parsed.sandboxIdleStopMs, parsed.observability);
  let child = await startSandbox(host, sandbox, 'Attached');
  started.push(child);
  return {
    sandbox,
    process: () => child,
    restart: async () => {
      child = await startSandbox(host, sandbox, 'Attached');
      started.push(child);
    },
  };
}

function options(directory: string, provider: ModelProvider, configText: string = config) {
  return {
    host,
    directory,
    session: 'test',
    configText,
    environment: {},
    fetch: offline,
    providers: [provider],
    evaluation: none,
    telemetry: silentTelemetry,
    notify: () => undefined,
  };
}

function openIn(sandbox: NamedSandbox, directory: string, provider: ModelProvider, configText: string = config): Promise<NodeSession> {
  return openNodeSessionInSandbox(options(directory, provider, configText), sandbox);
}

/** Sends one user message and waits for the turn to end. */
async function turn(opened: NodeSession, message: string): Promise<void> {
  const before = log(opened).filter((event) => event.kind === 'stopped').length;
  opened.session.send(message, 'Next');
  for (const started = Date.now(); log(opened).filter((event) => event.kind === 'stopped').length === before; ) {
    if (Date.now() - started > 60_000) throw new Error('the turn did not end within a minute');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function notices(opened: NodeSession): string[] {
  return log(opened).flatMap((event: AgentEvent) => (event.kind === 'sandbox_notice' ? [event.text] : []));
}

/** Waits until a condition holds, for what arrives over the sandbox's socket. */
async function eventually(what: string, holds: () => boolean): Promise<void> {
  for (const started = Date.now(); !holds(); ) {
    if (Date.now() - started > 20_000) throw new Error(`${what} did not happen within 20 s`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function lastResults(request: ModelRequest): string[] {
  return toolResults(request.items);
}

/** Every span a directory of signal files holds. */
function spansIn(directory: string): readonly Extract<Signal, { kind: 'Span' }>[] {
  const query: SignalQuery = { kinds: ['Span'], session: none, agent: none, component: none, level: none, since: none, until: none, limit: 100_000 };
  return readSignalDirectory(directory, query).flatMap((signal) => (signal.kind === 'Span' ? [signal] : []));
}

function anyFileHolds(directory: string, text: string): boolean {
  return readdirSync(directory).some((file) => readFileSync(join(directory, file), 'utf8').includes(text));
}

const scenarios: { readonly [name: string]: () => Promise<void> } = {
  // OB2, OB5: a program run in the sandbox's process is a span there, in the trace of the session's span that
  // ran it; the sandbox's signals hold no value of the session's secrets, which never reach the sandbox.
  signals: async () => {
    const secret = 'sk-ant-sandbox-signals-7d1e9c';
    const named = await namedSandbox('signals');
    const scripted = scriptedProvider('anthropic', [reply(call('c1', 'run_code', { code: 'console.log("ran"); return 1;' })), reply(say('Done.'))]);
    const directory = join(place('signals'), 'session');
    const opened = await openNodeSessionInSandbox({ ...options(directory, scripted.provider), environment: { ANTHROPIC_API_KEY: secret } }, named.sandbox);
    try {
      await turn(opened, `Run it. My key is ${secret}.`);
      assert.match(lastResults(scripted.requests.at(-1)!).join('\n'), /ran/);
      // The sandbox writes its signals under its own directory, beside its records (31).
      const sandboxSignals = join(sandboxPaths(named.sandbox.sandboxes, 'signals').directory, 'signals');
      const sessionSignals = join(directory, 'signals');
      const ran = spansIn(sessionSignals).find((span) => span.name === 'execute_code JavaScript');
      assert.ok(ran !== undefined, 'the session wrote the span of the program it ran');
      const served = spansIn(sandboxSignals).find((span) => span.name === 'execute_code JavaScript');
      assert.ok(served !== undefined, 'the sandbox wrote the span of the program it ran');
      assert.equal(served.component, 'sandbox');
      assert.equal(served.spanKind, 'Server');
      assert.equal(served.context.traceId, ran.context.traceId, 'the sandbox continues the session\'s trace');
      assert.deepEqual(served.parent, some(ran.context.spanId));
      assert.equal(anyFileHolds(sandboxSignals, secret), false, 'no signal of the sandbox holds the secret');
      assert.equal(anyFileHolds(sessionSignals, secret), false, 'no signal of the session holds the secret');
    } finally {
      await opened.workspace.terminate();
    }
  },
  shared: async () => {
    const shared = await namedSandbox('shared');
    const writer = scriptedProvider('anthropic', [
      reply(call('w1', 'write_file', { path: 'notes.txt', content: 'from the first session' })),
      reply(say('Written.')),
      reply(call('w2', 'write_file', { path: 'notes.txt', content: 'changed again' })),
      reply(say('Changed.')),
    ]);
    const reader = scriptedProvider('anthropic', [reply(call('r1', 'read_file', { path: 'notes.txt' })), reply(say('Read.')), reply(call('r2', 'read_file', { path: 'notes.txt' })), reply(say('Read again.'))]);
    // Opened at the same moment in a new sandbox: each puts the build's mounts in place, one after the other.
    const [first, second] = await Promise.all([
      openIn(shared.sandbox, join(place('shared-a'), 'session'), writer.provider),
      openIn(shared.sandbox, join(place('shared-b'), 'session'), reader.provider),
    ]);
    try {
      assert.deepEqual(first.sandbox, { kind: 'Named', name: 'shared' });
      // Both main agents work in the one tree.
      assert.equal(first.session.stateOf(MAIN_AGENT).layer, second.session.stateOf(MAIN_AGENT).layer);
      await turn(first, 'Write the note.');
      await turn(second, 'Read the note.');
      assert.match(lastResults(reader.requests.at(-1)!).join('\n'), /from the first session/);
      // Both stay open; the next write is there for the other session's next read, with no restart between.
      await turn(first, 'Change it.');
      await turn(second, 'Read it again.');
      assert.match(lastResults(reader.requests.at(-1)!).at(-1) ?? '', /changed again/);
      assert.equal(await readFile(second, '/workspace/notes.txt'), 'changed again');
      // Each session's log says, once, that it works in a sandbox it may share; the one that joined second names the other.
      assert.equal(notices(first).length, 1);
      assert.equal(notices(second).length, 1);
      const told = [...notices(first), ...notices(second)].join('\n');
      assert.match(told, /sandbox "shared"/);
      assert.match(told, /so far: session "test" in \S*shared-[ab]/);
      // The sandbox knows both sessions.
      const status = await sandboxStatus(sandboxPaths(shared.sandbox.sandboxes, 'shared'), 2_000);
      assert.deepEqual(status?.members.map((member) => member.connected), ['Connected', 'Connected']);
    } finally {
      await first.workspace.terminate();
      await second.workspace.terminate();
    }
    // Leaving does not end the sandbox: its realm is still there for the next session.
    const status = await sandboxStatus(sandboxPaths(shared.sandbox.sandboxes, 'shared'), 2_000);
    assert.equal(status?.realm, 'Running');
  },

  // More than two sessions at once: four open together, write in turns that run at the same time, and each then reads
  // what all four wrote. The sandbox knows all four, each connected.
  many: async () => {
    const shared = await namedSandbox('many');
    const names = ['a', 'b', 'c', 'd'];
    const providers = names.map((name) =>
      scriptedProvider('anthropic', [
        reply(call(`${name}1`, 'write_file', { path: `from-${name}.txt`, content: `written by ${name}` })),
        reply(say('Written.')),
        reply(...names.map((other) => call(`${name}-${other}`, 'read_file', { path: `from-${other}.txt` }))),
        reply(say('Read.')),
      ]),
    );
    const sessions = await Promise.all(names.map((name, index) => openIn(shared.sandbox, join(place(`many-${name}`), 'session'), providers[index]!.provider)));
    try {
      await Promise.all(sessions.map((opened) => turn(opened, 'Write your file.')));
      await Promise.all(sessions.map((opened) => turn(opened, 'Read every file.')));
      for (const [index, provider] of providers.entries()) {
        const seen = lastResults(provider.requests.at(-1)!).join('\n');
        for (const name of names) assert.match(seen, new RegExp(`written by ${name}`), `session ${names[index]!} read from-${name}.txt`);
      }
      // One tree for all four.
      assert.equal(new Set(sessions.map((opened) => opened.session.stateOf(MAIN_AGENT).layer)).size, 1);
      const status = await sandboxStatus(sandboxPaths(shared.sandbox.sandboxes, 'many'), 2_000);
      assert.deepEqual(status?.members.map((member) => member.connected), ['Connected', 'Connected', 'Connected', 'Connected']);
    } finally {
      for (const opened of sessions) await opened.workspace.terminate();
    }
  },

  rewind: async () => {
    const shared = await namedSandbox('rewind');
    const snapshotOf = (request: ModelRequest): string => {
      const found = lastResults(request).join('\n').match(/snapshot (\S+) taken/);
      if (found === null || found[1] === undefined) throw new Error('no snapshot was taken');
      return found[1];
    };
    let snapshot = '';
    const rewinder = respondingProvider('anthropic', [
      () => reply(call('a1', 'write_file', { path: 'kept.txt', content: 'kept' })),
      () => reply(call('a2', 'snapshot', { label: 'before the experiment' })),
      (request) => {
        snapshot = snapshotOf(request);
        return reply(say('Snapshot taken.'));
      },
      () => reply(call('a3', 'rewind', { to: snapshot })),
      () => reply(say('Rewound.')),
    ]);
    const other = scriptedProvider('anthropic', [
      reply(call('b1', 'write_file', { path: 'experiment.txt', content: 'an experiment' })),
      reply(say('Experimented.')),
      reply(call('b2', 'list_dir', { path: '.' })),
      reply(say('Looked.')),
    ]);
    const a = await openIn(shared.sandbox, join(place('rewind-a'), 'session'), rewinder.provider);
    const b = await openIn(shared.sandbox, join(place('rewind-b'), 'session'), other.provider);
    try {
      await turn(a, 'Write and take a snapshot.');
      await turn(b, 'Try an experiment.');
      assert.equal(await readFile(a, '/workspace/experiment.txt'), 'an experiment');
      await turn(a, 'Rewind to the snapshot.');
      // The tree is back where it was for both sessions, and both still work in it.
      await assert.rejects(readFile(b, '/workspace/experiment.txt'), /NotFound/);
      assert.equal(await readFile(b, '/workspace/kept.txt'), 'kept');
      assert.equal(a.session.stateOf(MAIN_AGENT).layer, b.session.stateOf(MAIN_AGENT).layer);
      // The rewinding session's log says what it did to the others.
      assert.match(notices(a).at(-1) ?? '', /changed it for every session in the sandbox; told: session "test" in .*rewind-b/);
      // The other session is told at once, while it is idle, and its model reads it at its next turn.
      await eventually('the notice to the other session', () => notices(b).some((notice) => /rewound the working tree/.test(notice)));
      const told = notices(b).find((notice) => /rewound the working tree/.test(notice)) ?? '';
      assert.match(told, new RegExp(`session "test" in \\S*rewind-a\\S* rewound the working tree of sandbox "rewind", which this session shares, to snapshot ${snapshot}`));
      assert.match(told, /\/workspace\/experiment\.txt/);
      await turn(b, 'Look around.');
      const read = other.requests.at(-1)!.items.flatMap((item) => (item.kind === 'Note' ? [item.text] : []));
      assert.ok(read.some((note) => note.startsWith('[sandbox] ') && note.includes('rewound the working tree')), 'the model was shown the notice');
      assert.doesNotMatch(lastResults(other.requests.at(-1)!).at(-1) ?? '', /experiment\.txt/);
    } finally {
      await a.workspace.terminate();
      await b.workspace.terminate();
    }
  },

  kill: async () => {
    const quick = JSON.parse(config);
    quick.processLimits.wallMs = 1_000;
    const quickConfig = JSON.stringify(quick);
    const shared = await namedSandbox('kill', quickConfig);
    // A WASI tool cannot be interrupted from inside the realm: only the hard kill ends it (7.1). Both sessions run
    // one, so whichever reaches the sandbox first runs and the other waits behind it: the order does not matter.
    const looping = (id: string): readonly ScriptedReply[] => [
      reply(call(`${id}1`, 'run_command', { command: 'awk', args: ['BEGIN { while (1) {} }'] })),
      reply(say('It was killed.')),
      reply(call(`${id}2`, 'run_code', { code: 'return 6 * 7;' })),
      reply(say('Recovered.')),
    ];
    const a = await openIn(shared.sandbox, join(place('kill-a'), 'session'), scriptedProvider('anthropic', looping('k')).provider, quickConfig);
    const b = await openIn(shared.sandbox, join(place('kill-b'), 'session'), scriptedProvider('anthropic', looping('q')).provider, quickConfig);
    try {
      const first = turn(a, 'Run the tool.');
      const second = turn(b, 'Run the tool too.');
      // One program runs and the other waits for its turn, until the kill.
      const paths = sandboxPaths(shared.sandbox.sandboxes, 'kill');
      for (const started = Date.now(); (await sandboxStatus(paths, 2_000))?.waiting !== 1; ) {
        if (Date.now() - started > 20_000) throw new Error('no program waited behind the other within 20 s');
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await Promise.all([first, second]);
      for (const session of [a, b]) {
        const outcome = log(session).find((event) => event.kind === 'tool_result' && event.ref.kind === 'Model');
        assert.ok(outcome?.kind === 'tool_result');
        assert.match(text(outcome.outcome.content.bytes), /killed|ended/i);
      }
      // Each recovers as it would with a realm of its own: the next program runs in a new realm on the same database.
      await turn(a, 'Try again.');
      await turn(b, 'Try again.');
      for (const session of [a, b]) {
        const results = log(session).filter((event) => event.kind === 'tool_result' && event.ref.kind === 'Model');
        const last = results.at(-1);
        assert.ok(last?.kind === 'tool_result' && last.outcome.kind === 'Succeeded', `the program after the kill ran: ${last?.kind === 'tool_result' ? text(last.outcome.content.bytes) : 'none'}`);
        assert.match(text(last.outcome.content.bytes), /42/);
      }
    } finally {
      await a.workspace.terminate();
      await b.workspace.terminate();
    }
  },

  crash: async () => {
    const shared = await namedSandbox('crash');
    const script = scriptedProvider('anthropic', [reply(call('c1', 'write_file', { path: 'before.txt', content: 'committed' })), reply(say('Written.'))]);
    const a = await openIn(shared.sandbox, join(place('crash-a'), 'session'), script.provider);
    const bDirectory = join(place('crash-b'), 'session');
    const b = await openIn(shared.sandbox, bDirectory, scriptedProvider('anthropic', []).provider);
    try {
      await turn(a, 'Write a file.');
      shared.process().kill('SIGKILL');
      await eventually('the sandbox process to be gone', () => shared.process().exitCode !== null || shared.process().signalCode !== null);
      await assert.rejects(readFile(b, '/workspace/before.txt'), /fwa sandbox start crash --sandboxes /);
      await shared.restart();
      // Both sessions reconnect at their next request and find what was committed before the kill.
      assert.equal(await readFile(b, '/workspace/before.txt'), 'committed');
      assert.equal(await readFile(a, '/workspace/before.txt'), 'committed');
    } finally {
      await a.workspace.terminate();
      await b.workspace.terminate();
    }
    // A session restarted joins again as the same member and finds its layer.
    const reopened = await openIn(shared.sandbox, bDirectory, scriptedProvider('anthropic', []).provider);
    try {
      assert.equal(await readFile(reopened, '/workspace/before.txt'), 'committed');
      const status = await sandboxStatus(sandboxPaths(shared.sandbox.sandboxes, 'crash'), 2_000);
      assert.equal(status?.members.length, 2);
    } finally {
      await reopened.workspace.terminate();
    }
  },

  // 30.1, 30.4: an import into a session in a named sandbox goes into the shared tree; a rewind rewinds it for every member.
  project: async () => {
    const turns = exampleConfig({ ...DEFAULT_EXAMPLE, memory: 'NoMemory', turnSnapshots: { kind: 'EachTurn' } });
    const shared = await namedSandbox('project', turns);
    const source = place('host');
    writeFileSync(join(source, 'notes.txt'), 'from the host\n');
    const a = await openIn(shared.sandbox, join(place('project-a'), 'session'), scriptedProvider('anthropic', [reply(call('a0', 'read_file', { path: 'notes.txt' }), call('a1', 'write_file', { path: 'notes.txt', content: 'changed\n' })), reply(say('Changed.'))]).provider, turns);
    const b = await openIn(shared.sandbox, join(place('project-b'), 'session'), scriptedProvider('anthropic', []).provider, turns);
    try {
      const scan = scanDirectory(source, a.config.project.import, hiddenPatterns(a.config.project.protectedPaths));
      if (!scan.ok) throw new Error(scan.error);
      const root = scan.value.root;
      const imported = await a.session.project.importFiles({ ...scan.value, source: root, read: async (path) => readListedFile(root, path) });
      assert.ok(imported.ok, imported.ok ? '' : imported.error);
      assert.equal(await readFile(b, '/workspace/notes.txt'), 'from the host\n');
      await turn(a, 'Change the notes.');
      assert.equal(await readFile(b, '/workspace/notes.txt'), 'changed\n');
      const base = a.session.project.importBase();
      assert.ok(base.ok);
      const diff = await a.session.project.unified(base.value.layer, base.value.move.sealed);
      assert.ok(diff.ok && /-from the host\n\+changed\n/.test(diff.value), JSON.stringify(diff));
      const rewound = await a.session.project.rewind(1);
      assert.ok(rewound.ok, rewound.ok ? '' : rewound.error);
      // The tree is back for both sessions, and the other one is told.
      assert.equal(await readFile(b, '/workspace/notes.txt'), 'from the host\n');
      assert.equal(a.session.stateOf(MAIN_AGENT).layer, b.session.stateOf(MAIN_AGENT).layer);
      await eventually('the notice to the other session', () => notices(b).some((notice) => /rewound the working tree/.test(notice)));
    } finally {
      await a.workspace.terminate();
      await b.workspace.terminate();
    }
  },

  guarded: async () => {
    const turns = exampleConfig({ ...DEFAULT_EXAMPLE, memory: 'NoMemory', turnSnapshots: { kind: 'EachTurn' } });
    const shared = await namedSandbox('guarded', turns);
    const directory = join(place('author'), 'session');
    const author = () => openIn(shared.sandbox, directory, scriptedProvider('anthropic', [
      reply(call('w', 'write_file', { path: 'mine.txt', content: 'first' })), reply(say('Done.')),
    ]).provider, turns);
    let a = await author();
    const b = await openIn(shared.sandbox, join(place('peer'), 'session'), scriptedProvider('anthropic', []).provider, turns);
    const layer = b.session.stateOf(MAIN_AGENT).layer;
    const peer = WorkspacePath.parse('/workspace/peer.txt');
    assert.ok(peer.ok);
    const path = peer.value;
    const edit = async (value: string) => {
      const result = await b.workspace.fs({ kind: 'Write', layer, path, mode: 'CreateOrOverwrite',
        content: textPayload(value), protected: [], guard: { kind: 'Unguarded' } });
      assert.equal(result.kind, 'Written');
    };
    const announcements = () => notices(b).filter(n => n.includes('rewound the working tree'));
    const moves = () => log(a).flatMap(e => e.kind === 'workspace_moved' ? [e.move.kind] : []);
    try {
      await turn(a, 'Create mine.txt.');
      assert.equal(await readFile(b, '/workspace/mine.txt'), 'first');
      const attempts: string[] = [];
      for (const cut of ['edit', 'snapshot', 'before seal', 'before commit', 'after commit']) {
        const fs = a.workspace.fs.bind(a.workspace);
        let hit = false;
        a.workspace.fs = async request => {
          if (request.kind === 'Snapshot' && cut === 'before seal') {
            hit = true;
            throw new Error('injected interruption');
          }
          if (request.kind !== 'RewindShared') return fs(request);
          hit = true;
          assert.equal(request.mode, 'Apply');
          if (cut === 'before commit') throw new Error('injected interruption');
          if (cut === 'edit') await edit(cut);
          if (cut === 'snapshot') {
            const snap = await b.workspace.fs({ kind: 'Snapshot', layer, key: 'other', label: 'peer snapshot' });
            assert.equal(snap.kind, 'Snapshotted');
          }
          const result = await fs(request);
          if (cut === 'after commit') {
            assert.equal(result.kind, 'Rewound');
            throw new Error('injected interruption');
          }
          return result;
        };
        if (cut === 'edit' || cut === 'snapshot') {
          const result = await a.session.project.rewind(1);
          assert.ok(!result.ok && /shared tree changed/.test(result.error), JSON.stringify(result));
          a.workspace.fs = fs;
        } else {
          await assert.rejects(a.session.project.rewind(1), /injected interruption/);
          assert.ok(a.session.project.unfinished());
          await a.workspace.terminate();
          letGoOfSessionDirectory(directory);
          await edit(cut);
          a = await author();
        }
        assert.ok(hit, cut);
        await a.session.settled();
        assert.ok(!a.session.project.unfinished());
        const committed = cut === 'after commit';
        attempts.push(committed ? 'Rewound' : 'RewindAbandoned');
        assert.deepEqual(moves(), attempts, cut);
        const history = await a.session.project.turns();
        assert.equal(history[0]?.state === 'Undone', committed, cut);
        assert.equal(await readFile(a, '/workspace/peer.txt'), cut === 'snapshot' ? 'edit' : cut);
        if (committed) {
          await assert.rejects(readFile(b, '/workspace/mine.txt'), /NotFound/);
          await eventually('the one committed rewind', () => announcements().length === 1);
        } else {
          assert.equal(await readFile(b, '/workspace/mine.txt'), 'first');
          assert.deepEqual(announcements(), []);
        }
      }
      // A second restart must neither repeat the operation nor publish a second notice.
      await a.workspace.terminate();
      letGoOfSessionDirectory(directory);
      a = await author();
      await a.session.settled();
      assert.deepEqual(moves(), attempts);
      assert.equal(await readFile(a, '/workspace/peer.txt'), 'after commit');
      assert.equal(announcements().length, 1);
    } finally {
      await a.workspace.terminate();
      await b.workspace.terminate();
    }
  },

  isolated: async () => {
    const shared = await namedSandbox('isolated');
    const source = place('copy');
    writeFileSync(join(source, 'first.txt'), 'one');
    writeFileSync(join(source, 'last.txt'), 'two');
    const directory = join(place('author'), 'session');
    const author = () => openIn(shared.sandbox, directory, scriptedProvider('anthropic', []).provider);
    let a = await author();
    const b = await openIn(shared.sandbox, join(place('peer'), 'session'), scriptedProvider('anthropic', []).provider);
    try {
      const scan = scanDirectory(source, a.config.project.import, hiddenPatterns(a.config.project.protectedPaths));
      assert.ok(scan.ok);
      const { root } = scan.value;
      const tree = b.session.stateOf(MAIN_AGENT).layer;
      const file = WorkspacePath.parse('/workspace/peer.txt');
      assert.ok(file.ok);
      const peerWrite = async (value: string) => {
        const reply = await b.workspace.fs({ kind: 'Write', layer: tree, path: file.value, content: textPayload(value),
          mode: 'CreateOrOverwrite', protected: [], guard: { kind: 'Unguarded' } });
        assert.equal(reply.kind, 'Written');
      };
      async function* splitFirst() {
        yield textPayload('o').bytes;
        // A peer never sees an incomplete file, even between requests.
        await assert.rejects(readFile(b, '/workspace/first.txt'), /NotFound/);
        yield textPayload('ne').bytes;
      }
      for (const reason of ['source lost', 'peer changed']) {
        const result = await a.session.project.importFiles({ ...scan.value, source: root, read: async path => {
          if (path === 'last.txt') {
            // The first file is durable on the staging fork, still invisible to b.
            await assert.rejects(readFile(b, '/workspace/first.txt'), /NotFound/);
            await peerWrite(reason);
            if (reason === 'source lost') throw new Error(reason);
          }
          return path === 'first.txt' ? splitFirst() : readListedPieces(root, path);
        } });
        assert.ok(!result.ok);
        assert.match(result.error, reason === 'source lost' ? /source lost/ : /shared tree changed/);
        assert.equal(await readFile(b, '/workspace/peer.txt'), reason);
        await assert.rejects(readFile(b, '/workspace/first.txt'), /NotFound/);
        assert.ok(!a.session.project.importBase().ok);
        assert.ok(!a.session.project.unfinished());
      }
      // Lose the response after the real broker and workspace have published.
      // Only the session's Staged intent is available to the next agent.
      const finish = a.workspace.finishSharedImport.bind(a.workspace);
      a.workspace.finishSharedImport = async (...args) => {
        await finish(...args);
        throw new Error('lost final response');
      };
      await assert.rejects(a.session.project.importFiles({
        ...scan.value, source: root, read: async path => path === 'first.txt' ? splitFirst() : readListedPieces(root, path),
      }), /lost final response/);
      assert.ok(a.session.project.unfinished());
      await a.workspace.terminate();
      letGoOfSessionDirectory(directory);
      assert.equal(await readFile(b, '/workspace/first.txt'), 'one');
      assert.equal(await readFile(b, '/workspace/last.txt'), 'two');
      await peerWrite('after publication');
      a = await author();
      await a.session.settled();
      const imported = a.session.project.importBase();
      assert.ok(imported.ok);
      assert.equal(log(a).filter(event => event.kind === 'workspace_moved' && event.move.kind === 'Imported').length, 1);
      const { id, sealed } = imported.value.move;
      assert.deepEqual(await a.workspace.finishSharedImport(tree, id, 'Publish'), some(sealed));
      assert.deepEqual(await b.workspace.finishSharedImport(tree, id, 'Publish'), none);
      assert.equal(await readFile(b, '/workspace/peer.txt'), 'after publication');
      assert.ok(!notices(b).some(notice => notice.includes('rewound the working tree')));
    } finally {
      await a.workspace.terminate();
      await b.workspace.terminate();
    }
  },

  bases: async () => {
    const shallow = config.replace(/"maxLayerDepth":\s*16/, '"maxLayerDepth":4');
    const shared = await namedSandbox('bases', shallow);
    const openMember = () => openIn(shared.sandbox, join(place('member'), 'session'), scriptedProvider('anthropic', []).provider, shallow);
    const a = await openMember();
    const b = await openMember();
    const source = place('copies');
    const copy = async (member: NodeSession, value: string) => {
      writeFileSync(join(source, 'file.txt'), value + '\n');
      const scan = scanDirectory(source, member.config.project.import, hiddenPatterns(member.config.project.protectedPaths));
      assert.ok(scan.ok);
      const result = await member.session.project.importFiles({ ...scan.value, source, read: async path => readListedFile(source, path) });
      if (!result.ok) throw new Error(result.error);
      return result.value;
    };
    try {
      const first = await copy(a, 'original');
      const old = await copy(b, 'other');
      const tree = first.layer;
      for (let i = 0; i < 6; i++) {
        const next = await copy(b, `version ${i}`);
        // A delayed retry of the old publication must never restore its pin.
        assert.deepEqual(await b.workspace.finishSharedImport(tree, old.id, 'Publish'), some(old.sealed));
        const diff = await a.session.project.unified(tree, first.sealed);
        assert.ok(diff.ok);
        assert.match(diff.value, new RegExp(`-original\\n\\+version ${i}`));
        assert.deepEqual(await b.session.project.unified(tree, next.sealed), { ok: true, value: '' });
      }
    } finally {
      await a.workspace.terminate();
      await b.workspace.terminate();
    }
  },

  strict: async () => {
    const shared = await namedSandbox('strict');
    const ownDirectory = join(place('strict-own'), 'session');
    const own = await openNodeSession(options(ownDirectory, scriptedProvider('anthropic', []).provider));
    await own.workspace.terminate();
    await assert.rejects(openIn(shared.sandbox, ownDirectory, scriptedProvider('anthropic', []).provider), /made with a sandbox of its own; open it without --sandbox/);

    const namedDirectory = join(place('strict-named'), 'session');
    const named = await openIn(shared.sandbox, namedDirectory, scriptedProvider('anthropic', []).provider);
    await named.workspace.terminate();
    await assert.rejects(openNodeSession(options(namedDirectory, scriptedProvider('anthropic', []).provider)), /made in sandbox "strict"; open it with --sandbox/);

    const other = JSON.parse(config);
    other.filesystem.maxFileBytes = 1024;
    await assert.rejects(openIn(shared.sandbox, join(place('strict-settings'), 'session'), scriptedProvider('anthropic', []).provider, JSON.stringify(other)), /does not fit sandbox "strict": maxFileBytes is/);

    const missing = { sandboxes: shared.sandbox.sandboxes, name: 'missing' };
    await assert.rejects(openIn(missing, join(place('strict-missing'), 'session'), scriptedProvider('anthropic', []).provider), /there is no sandbox "missing" in .*fwa sandbox create missing/);
  },
};

const run = scenarios[scenario];
if (run === undefined) throw new Error(`there is no scenario "${scenario}"`);
await run();
process.stdout.write(`${scenario}: passed\n`);
process.exit(0);
