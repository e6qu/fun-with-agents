import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { none } from '@fwa/core';
import { ClientService, MAIN_AGENT, NoticeFanout } from '@fwa/runtime';
import { agentProcess } from '@fwa/host-node/testing';
import { DEFAULT_EXAMPLE, call, exampleConfig, reply, say, scriptedProvider, scriptedProviderByAgent } from '../src/index.ts';
import type { ScriptedReply } from '../src/index.ts';
import { log, open, readFile, settled, tempDirectory, untilKilled } from './support.ts';

const driver = fileURLToPath(new URL('../src/drivers/crash-driver.ts', import.meta.url));
// No memory directory here: these tests name kill points by event, and an index read at the start of the epoch would be one more.
const config = exampleConfig({ ...DEFAULT_EXAMPLE, memory: 'NoMemory' });

/** Runs the session in another process until it kills itself at `dieAt`. Returns the events it committed. */
function runUntilKilled(directory: string, script: readonly ScriptedReply[], dieAt: string): Promise<string[]> {
  const configFile = join(directory, 'config.json');
  const scriptFile = join(directory, 'script.json');
  writeFileSync(configFile, config);
  writeFileSync(scriptFile, JSON.stringify(script));
  // On Deno the driver runs with the permissions the launcher gives the agent, so this also shows they are enough.
  return untilKilled(agentProcess(driver, [directory, configFile, scriptFile, 'Do the work.', dieAt], directory, configFile), dieAt, 60_000);
}

test('M1: the session survives a kill mid-tool-call; the interrupted call is reported as outcome unknown', async () => {
  const script = [reply(say('Writing.'), call('c1', 'write_file', { path: 'a.txt', content: 'one' })), reply(call('c2', 'read_file', { path: 'a.txt' })), reply(say('Recovered and done.'))];
  const directory = tempDirectory('kill-tool');
  // Killed the instant the tool call is committed: the write was never sent to the workspace.
  const before = await runUntilKilled(directory, script, 'tool_call');
  assert.deepEqual(before, ['user_message', 'model_call', 'assistant_message', 'tool_call']);

  const scripted = scriptedProvider('anthropic', script);
  const opened = await open(directory, config, scripted.provider);
  try {
    const state = await settled(opened);
    assert.deepEqual(state.phase, { kind: 'Stopped', reason: { kind: 'Completed' } });
    const kinds = log(opened).map((event) => event.kind);
    assert.deepEqual(kinds.slice(0, 6), ['user_message', 'model_call', 'assistant_message', 'tool_call', 'tool_outcome_unknown', 'model_call']);
    // The model was told the outcome is unknown and to verify, and it did.
    const told = scripted.requests[0]!.items.find((item) => item.kind === 'ToolResults');
    assert.ok(told?.kind === 'ToolResults');
    assert.equal(told.results[0].status, 'Error');
    assert.match(new TextDecoder().decode(told.results[0].content.bytes), /outcome unknown/);
  } finally {
    await opened.workspace.terminate();
  }
});

test('M2 and T6: a code-mode run resumes after a kill by replay, without repeating applied effects', async () => {
  const program = [
    'await tools.write_file({ path: "first.txt", content: "one", });',
    'const before = await tools.list_dir({ path: "." });',
    'await tools.write_file({ path: "second.txt", content: "entries seen: " + before.entries.length });',
    'return "finished";',
  ].join('\n');
  const script = [reply(call('c1', 'run_code', { code: program })), reply(say('All done.'))];
  const directory = tempDirectory('kill-code');
  // Killed right after the first write's result is committed, before the program is told.
  const before = await runUntilKilled(directory, script, 'tool_result:0');
  assert.deepEqual(before.slice(-3), ['host_call', 'tool_call:0', 'tool_result:0']);

  const scripted = scriptedProvider('anthropic', script);
  const opened = await open(directory, config, scripted.provider);
  try {
    const state = await settled(opened);
    assert.deepEqual(state.phase, { kind: 'Stopped', reason: { kind: 'Completed' } });
    const events = log(opened);
    const firstWrites = events.filter((event) => event.kind === 'tool_call' && event.ref.kind === 'Code' && event.ref.index === 0);
    assert.equal(firstWrites.length, 1, 'the first write was applied once and not repeated on replay');
    assert.ok(events.some((event) => event.kind === 'process_killed'), 'the lost process is on record');
    assert.equal(await readFile(opened, '/workspace/first.txt'), 'one');
    assert.equal(await readFile(opened, '/workspace/second.txt'), 'entries seen: 1');
    const result = events.find((event) => event.kind === 'tool_result' && event.ref.kind === 'Model');
    assert.ok(result?.kind === 'tool_result' && result.outcome.kind === 'Succeeded');
    assert.equal(new TextDecoder().decode(result.outcome.content.bytes), 'returned: "finished"');
  } finally {
    await opened.workspace.terminate();
  }
});

/** The effects `main` left waiting in the outbox, each made what version 4 stored by `older`. Returns their kinds. */
function storeAsVersionFour(directory: string, older: (value: unknown) => unknown): string[] {
  const database = new DatabaseSync(join(directory, 'session.sqlite'));
  try {
    const waiting = database
      .prepare("SELECT ord, body FROM outbox WHERE actor = 'main' AND settled = 0 ORDER BY ord")
      .all()
      .map((row) => ({ ord: Number(row['ord']), body: String(row['body']) }));
    const update = database.prepare('UPDATE outbox SET body = ? WHERE ord = ?');
    return waiting.map((row) => {
      const stored = JSON.stringify(older(JSON.parse(row.body)));
      update.run(stored, row.ord);
      return `${JSON.parse(stored).body.kind}${stored === row.body ? '' : ' (changed)'}`;
    });
  } finally {
    database.close();
  }
}

/** `value` without what versions 5 and 7 added to an effect: a write's or an edit's read guard, and every read-only zone. */
function atVersionFour(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(atVersionFour);
  if (typeof value !== 'object' || value === null) return value;
  const out: { [key: string]: unknown } = {};
  for (const [key, item] of Object.entries(value)) if (key !== 'protected') out[key] = atVersionFour(item);
  if ((out['kind'] === 'Write' || out['kind'] === 'Edit') && 'layer' in out) delete out['guard'];
  return out;
}

test('X16, M2: a program an earlier version left waiting in the outbox, stored as version 4 stored it, runs once when version 7 opens the session', async () => {
  const program = ['await tools.write_file({ path: "ran.txt", content: "once" });', 'return "finished";'].join('\n');
  const script = [reply(call('c1', 'run_code', { code: program })), reply(say('All done.'))];
  const directory = tempDirectory('outbox-v4-code');
  // Killed the instant the call is committed: the program waits in the outbox and has not started.
  const before = await runUntilKilled(directory, script, 'tool_call');
  assert.deepEqual(before.slice(-1), ['tool_call']);
  assert.deepEqual(storeAsVersionFour(directory, atVersionFour), ['WorkspaceOp (changed)'], 'the program waits, with no read-only zones on its access');

  const scripted = scriptedProvider('anthropic', script);
  const opened = await open(directory, config, scripted.provider);
  try {
    assert.deepEqual((await settled(opened)).phase, { kind: 'Stopped', reason: { kind: 'Completed' } });
    const events = log(opened);
    assert.equal(events.filter((event) => event.kind === 'process_killed').length, 1, 'the lost run is on record once');
    const writes = events.filter((event) => event.kind === 'tool_call' && event.ref.kind === 'Code');
    assert.equal(writes.length, 1, 'the program ran once: its one write was made once');
    const results = events.filter((event) => event.kind === 'tool_result' && event.ref.kind === 'Model');
    assert.equal(results.length, 1);
    const [result] = results;
    assert.ok(result?.kind === 'tool_result' && result.outcome.kind === 'Succeeded');
    assert.equal(new TextDecoder().decode(result.outcome.content.bytes), 'returned: "finished"');
    assert.equal(await readFile(opened, '/workspace/ran.txt'), 'once');
  } finally {
    await opened.workspace.terminate();
  }
});

test('X16, M1, PJ5: a write version 4 left waiting, with no read guard and no zones, is read when version 7 opens the session and reported once as outcome unknown', async () => {
  const script = [reply(call('c1', 'write_file', { path: 'a.txt', content: 'one' })), reply(say('Checked; done.'))];
  const directory = tempDirectory('outbox-v4-write');
  const before = await runUntilKilled(directory, script, 'tool_call');
  assert.deepEqual(before.slice(-1), ['tool_call']);
  assert.deepEqual(storeAsVersionFour(directory, atVersionFour), ['WorkspaceOp (changed)'], 'the write waits, with no guard and no zones');

  const scripted = scriptedProvider('anthropic', script);
  const opened = await open(directory, config, scripted.provider);
  try {
    assert.deepEqual((await settled(opened)).phase, { kind: 'Stopped', reason: { kind: 'Completed' } });
    const kinds = log(opened).map((event) => event.kind);
    assert.equal(kinds.filter((kind) => kind === 'tool_outcome_unknown').length, 1);
    assert.deepEqual(kinds.slice(0, 5), ['user_message', 'model_call', 'assistant_message', 'tool_call', 'tool_outcome_unknown']);
  } finally {
    await opened.workspace.terminate();
  }
});

test('K7: recovery that keeps failing at one event halts the agent once, after the last event, and it stays halted', async () => {
  const directory = tempDirectory('crash-loop');
  const first = await open(directory, config, scriptedProvider('anthropic', [reply(say('Done.'))]).provider);
  try {
    first.session.send('Say done.', 'Next');
    await settled(first);
  } finally {
    await first.workspace.terminate();
  }
  // One event of the log no longer parses: every start fails at it, at the same position.
  const database = new DatabaseSync(join(directory, 'session.sqlite'));
  const rows = (): { seq: number; kind: string; body: string }[] =>
    database
      .prepare("SELECT seq, kind, body FROM events WHERE actor = 'main' ORDER BY seq")
      .all()
      .map((row) => ({ seq: Number(row['seq']), kind: String(row['kind']), body: String(row['body']) }));
  try {
    database.prepare("UPDATE events SET body = ? WHERE actor = 'main' AND seq = 0").run('{"kind":"user_message"}');
    const before = rows();
    const last = before.at(-1)!.seq;
    const reopen = () => open(directory, config, scriptedProvider('anthropic', []).provider);

    // crashLoopLimit is 3: the first start and three more fail.
    for (let attempt = 1; attempt <= 4; attempt++) await assert.rejects(reopen(), /event 0 does not parse/, `start ${attempt} fails at the event`);

    const halted = await reopen();
    try {
      const after = rows();
      assert.equal(after.length, before.length + 1, 'one event is added');
      const stopped = after.at(-1)!;
      assert.equal(stopped.seq, last + 1, 'after the last event, not at the sequence number of a state that could not be rebuilt');
      assert.equal(stopped.kind, 'stopped');
      assert.deepEqual(JSON.parse(stopped.body).reason, { kind: 'RecoveryFailed', detail: `recovery failed 4 times at event ${last}` });
      assert.ok(halted.notices.some((notice) => notice.kind === 'Event' && notice.event.kind === 'stopped'), 'clients hear of it');
    } finally {
      await halted.workspace.terminate();
    }

    // Opened again, it is still halted, it opens, and nothing more is written.
    const again = await reopen();
    try {
      const { session } = again;
      const service = new ClientService(session, new NoticeFanout(), { followQueueLimit: 16, sandbox: again.sandbox, signals: { kind: 'Files' } });
      const refused = service.send({ text: 'nothing should be queued', images: [], priority: 'Later', trace: none });
      assert.ok(!refused.ok && refused.error.kind === 'BadRequest');
      assert.match(refused.error.detail, /halted/);
      assert.equal(session.messageAllowed(MAIN_AGENT).kind, 'NotNow');
      assert.equal(session.sendTo(MAIN_AGENT, none, 'new turn', [], 'Next').ok, false);
      assert.equal(session.sendWithImages(none, 'new turn', [], 'Next').ok, false);
      assert.equal(session.changeModel(session.stateOf(MAIN_AGENT).model.model).ok, false);
      session.send('late message', 'Next');
      session.stop();
      assert.equal(database.prepare("SELECT count(*) AS n FROM mailbox WHERE actor = 'main'").get()?.['n'], 0);
    } finally {
      await again.workspace.terminate();
    }
    assert.equal(rows().length, before.length + 1);
  } finally {
    database.close();
  }
});

test('K2, L4: a child recorded at an earlier time than its parent, as a clock that stepped back records it, is still started after its parent', async () => {
  const brief = {
    role: 'implementer',
    objective: 'Say that nothing needs doing.',
    context: [{ kind: 'Note', text: 'There is nothing to change.' }],
    boundaries: { kind: 'WriteScope', paths: ['/workspace/lib'] },
    output: { kind: 'Text' },
    acceptance: [{ kind: 'Executable', name: 'nothing', language: 'Python', code: 'pass' }],
    step_cap: 4,
    budget: { tokens: 100000, spend_micro_usd: 2000000, wall_ms: 120000 },
  };
  const script = {
    main: [reply(call('m1', 'spawn', brief)), reply(call('m2', 'wait', { children: ['main.1'] })), reply(say('Done.'))],
    'main.1': [reply(say('Nothing to do.'))],
  };
  const directory = tempDirectory('clock-back');
  const first = await open(directory, config, scriptedProviderByAgent('anthropic', script).provider);
  try {
    first.session.send('Use a subagent.', 'Next');
    assert.deepEqual((await settled(first, 90_000)).phase, { kind: 'Stopped', reason: { kind: 'Completed' } });
    assert.deepEqual(first.session.agentIds(), ['main', 'main.1']);
  } finally {
    await first.workspace.terminate();
  }
  const database = new DatabaseSync(join(directory, 'session.sqlite'));
  try {
    database.prepare("UPDATE actors SET created_at = (SELECT created_at FROM actors WHERE id = 'main') - 60000 WHERE id = 'main.1'").run();
  } finally {
    database.close();
  }
  const reopened = await open(directory, config, scriptedProviderByAgent('anthropic', script).provider);
  try {
    assert.deepEqual(reopened.session.agentIds(), ['main', 'main.1']);
  } finally {
    await reopened.workspace.terminate();
  }
});
