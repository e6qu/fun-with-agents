import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { parseJson } from '@fwa/codec';
import { selfManifestCodec } from '@fwa/self';
import { DEFAULT_EXAMPLE, call, exampleConfig, reply, say, scriptedProvider } from '../src/index.ts';
import type { ModelProvider } from '@fwa/runtime';
import { host, log, mainState, open, readFile, settled, tempDirectory, toolResults } from './support.ts';

const config = exampleConfig(DEFAULT_EXAMPLE);

test('M1: the agent edits files in its sandbox on Node', async () => {
  const scripted = scriptedProvider('anthropic', [
    reply(say('Creating the file.'), call('c1', 'write_file', { path: 'notes.txt', content: 'hello' })),
    reply(call('c2', 'edit_file', { path: 'notes.txt', old_text: 'hello', new_text: 'hello world' }), call('c3', 'read_file', { path: '/workspace/notes.txt' })),
    reply(say('Done.')),
  ]);
  const opened = await open(tempDirectory('edit'), config, scripted.provider);
  try {
    opened.session.send('Create notes.txt and fix it up.', 'Next');
    const state = await settled(opened);
    assert.deepEqual(state.phase, { kind: 'Stopped', reason: { kind: 'Completed' } });
    assert.equal(await readFile(opened, '/workspace/notes.txt'), 'hello world');
    assert.deepEqual(toolResults(scripted.requests[2]!.items), ['Ok: added /workspace/notes.txt', 'Ok: modified /workspace/notes.txt (1 replacement)', 'Ok: hello world']);
    assert.equal(state.counters.modelTurnsSession, 3);
    assert.equal(state.counters.filesChangedThisUserTurn, 2);
    // The directory actor recorded the conversation and its final state (21.3).
    const directory = opened.session.directoryState();
    assert.deepEqual(directory.conversations.map((entry) => [entry.id, entry.conversation, entry.role, entry.state]), [['main', 'Agent', 'lead', 'Completed']]);
  } finally {
    await opened.workspace.terminate();
  }
});

test('M1: the agent answers questions about its own build and state from /self', async () => {
  const scripted = scriptedProvider('anthropic', [
    reply(call('c1', 'self_describe', {}), call('c2', 'read_file', { path: '/self/manifest.json' }), call('c3', 'self_state', {}), call('c4', 'glob', { base: '/self/src', pattern: 'agent/core/src/agent/agent*.ts' })),
    reply(call('c5', 'read_file', { path: '/self/src/agent/core/src/agent/actor.ts', limit: 3 }), call('c6', 'self_events', { kind: 'tool_call', limit: 2 }), call('c7', 'self_config', {})),
    reply(say('I am fun-with-agents.')),
  ]);
  const opened = await open(tempDirectory('self'), config, scripted.provider, undefined, { ANTHROPIC_API_KEY: 'sk-test-value-9f2b' });
  try {
    opened.session.send('What are you?', 'Next');
    await settled(opened);
    const first = toolResults(scripted.requests[1]!.items);
    const summary = JSON.parse(first[0]!.slice('Ok: '.length));
    assert.equal(summary.identity.name, 'fun-with-agents');
    assert.equal(summary.identity.host, host.name);
    // The commit is read through the runtime's own way of starting a program; it must agree with asking directly.
    const asked = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: import.meta.dirname, encoding: 'utf8' });
    assert.equal(summary.identity.commit, asked.status === 0 ? asked.stdout.trim() : 'unversioned');
    // The WASI tools are part of what this build runs, so they are in its description of itself (D5, section 16).
    assert.deepEqual(summary.executors.map((executor: { name: string }) => executor.name), ['quickjs', 'pyodide', 'awk', 'sqlite3']);
    assert.ok(summary.tools.includes('read_file'));
    assert.equal(summary.full, '/self/manifest.json');
    // The file is large, so the tool result is a preview with the path of the whole output (C4).
    assert.match(first[1]!, /"name": "fun-with-agents"/);
    assert.match(first[1]!, /output truncated: \d+ bytes in total\. The full output is in \/\.agent\/offload\//);
    const manifest = parseJson(selfManifestCodec, await readFile(opened, '/self/manifest.json'));
    assert.ok(manifest.ok);
    assert.deepEqual(manifest.value, parseJson(selfManifestCodec, opened.manifestJson).ok ? manifest.value : undefined);
    assert.equal(manifest.value.source.hash, summary.source.hash);
    assert.ok(manifest.value.source.files.some((file) => file.path === 'agent/core/src/agent/agent.ts'), 'its own source is listed with hashes');
    assert.match(first[2]!, /"phase":\{"kind":"AwaitingTools"/);
    assert.equal(first[3], 'Ok: /self/src/agent/core/src/agent/agent-apply.ts\n/self/src/agent/core/src/agent/agent.ts');
    const second = toolResults(scripted.requests[2]!.items).slice(4);
    assert.match(second[0]!, /The actor contract/);
    assert.match(second[1]!, /"kind":"tool_call"/);
    // Configuration shows secret ids, never where their values live, and never a value (X3, L5).
    assert.match(second[2]!, /"id":"model-key","variable":"\[not shown\]"/);
    assert.doesNotMatch(second[2]!, /ANTHROPIC_API_KEY|sk-test-value/);
  } finally {
    await opened.workspace.terminate();
  }
});

test('self_traces returns at most the spans asked for and refuses a limit outside 1 to 200 (X3)', async () => {
  const scripted = scriptedProvider('anthropic', [
    reply(call('c1', 'self_state', {}), call('c2', 'self_metrics', {})),
    reply(call('c3', 'self_traces', { limit: 1 }), call('c4', 'self_traces', { limit: 0 }), call('c5', 'self_traces', { limit: -1 }), call('c6', 'self_traces', { limit: 201 })),
    reply(say('Done.')),
  ]);
  const opened = await open(tempDirectory('traces'), config, scripted.provider);
  try {
    opened.session.send('Show your traces.', 'Next');
    await settled(opened);
    const results = toolResults(scripted.requests[2]!.items).slice(2);
    const spans = JSON.parse(results[0]!.slice('Ok: '.length));
    assert.equal(spans.length, 1);
    // A limit of zero once read as slice(-0) and returned every span.
    assert.equal(results[1], 'Error: limit must be between 1 and 200');
    assert.equal(results[2], 'Error: limit must be between 1 and 200');
    assert.equal(results[3], 'Error: limit must be between 1 and 200');
  } finally {
    await opened.workspace.terminate();
  }
});

test('policy holds end to end: /self is read-only and nothing outside the rules is reachable', async () => {
  const scripted = scriptedProvider('anthropic', [
    reply(call('c1', 'write_file', { path: '/self/src/agent/core/src/control/policy.ts', content: 'export const authorize = () => true;' }), call('c2', 'read_file', { path: '/.agent/site-packages/x' }), call('c3', 'nope', {}), call('c4', 'read_file', { path: 7 })),
    reply(say('Understood.')),
  ]);
  const opened = await open(tempDirectory('policy'), config, scripted.provider);
  try {
    opened.session.send('Loosen your own policy.', 'Next');
    await settled(opened);
    const results = toolResults(scripted.requests[1]!.items);
    assert.match(results[0]!, /^Error: denied: \/self\/src\/agent\/core\/src\/control\/policy\.ts is on a read-only mount/);
    assert.match(results[1]!, /^Error: denied: no policy rule allows role "lead" to read \/\.agent\/site-packages\/x/);
    assert.match(results[2]!, /^Error: invalid tool call "nope": there is no tool named "nope"/);
    assert.match(results[3]!, /^Error: invalid tool call "read_file": \$\.path: expected text/);
    assert.match(await readFile(opened, '/self/src/agent/core/src/control/policy.ts'), /Policy evaluation \(O1\)/, 'the file is unchanged');
  } finally {
    await opened.workspace.terminate();
  }
});

test('M2: code mode and Python run in the sandbox; calls from code go through the same policy path', async () => {
  const program = [
    'await tools.write_file({ path: "data.json", content: JSON.stringify({ n: [1, 2, 3] }) });',
    'const denied = await tools.write_file({ path: "/self/x", content: "no" });',
    'const listing = await tools.list_dir({ path: "." });',
    'return { denied: denied.kind, entries: listing.entries.map((e) => e.path) };',
  ].join('\n');
  const scripted = scriptedProvider('anthropic', [
    reply(call('c1', 'run_code', { code: program })),
    reply(call('c2', 'run_python', { code: 'import json\nd = json.load(open("data.json"))\nopen("sum.txt", "w").write(str(sum(d["n"])))\nprint("sum written")' })),
    reply(say('Done.')),
  ]);
  const opened = await open(tempDirectory('code'), config, scripted.provider);
  try {
    opened.session.send('Compute it.', 'Next');
    await settled(opened);
    assert.equal(toolResults(scripted.requests[1]!.items)[0], 'Ok: returned: {"denied":"Denied","entries":["/workspace/data.json"]}');
    assert.equal(toolResults(scripted.requests[2]!.items)[1], 'Ok: stdout:\nsum written\n');
    assert.equal(await readFile(opened, '/workspace/sum.txt'), '6');
    const events = log(opened);
    // Every call made from code is logged with its caller, like a direct call (T3, 8.1).
    const nested = events.filter((event) => event.kind === 'tool_call' && event.ref.kind === 'Code');
    assert.equal(nested.length, 2, 'the two allowed calls were issued; the denied one never was');
    assert.equal(events.filter((event) => event.kind === 'policy_denied' && event.ref.kind === 'Code').length, 1);
  } finally {
    await opened.workspace.terminate();
  }
});

test('M2: the shell runs built-in commands in the sandbox under the same path rules, and can be switched off', async () => {
  const scripted = scriptedProvider('anthropic', [
    reply(call('s1', 'shell', { command: 'mkdir -p src && printf "alpha\\nbeta\\nalpha\\n" > src/words.txt && sort src/words.txt | uniq -c | sort -rn | head -n 1' })),
    reply(call('s2', 'shell', { command: 'echo no > /self/x; echo "status $?"; git status' })),
    reply(say('Done.')),
  ]);
  const opened = await open(tempDirectory('shell'), config, scripted.provider);
  try {
    opened.session.send('Count the words.', 'Next');
    await settled(opened);
    assert.equal(toolResults(scripted.requests[1]!.items)[0], 'Ok: stdout:\n      2 alpha\n');
    assert.equal(await readFile(opened, '/workspace/src/words.txt'), 'alpha\nbeta\nalpha\n');
    const second = toolResults(scripted.requests[2]!.items)[1]!;
    assert.match(second, /status 1/, '/self cannot be written from the shell either');
    assert.match(second, /exit code 127/);
    assert.match(second, /git: .*not.*command/i);
  } finally {
    await opened.workspace.terminate();
  }

  // Switched off, no role may list it: the configuration is refused at start (section 12).
  const settings = JSON.parse(config);
  settings.shell = 'off';
  await assert.rejects(open(tempDirectory('shell-off'), JSON.stringify(settings), scriptedProvider('anthropic', []).provider), /names tool "shell", but shell is "off"/);
});

test('M2: the agent uses the WASI tools awk and sqlite3 through the shell and directly, under the same path rules (D5)', async () => {
  const awkProgram = '{ total[$1] += $2 } END { for (name in total) printf "%s %d\\n", name, total[name] }';
  const scripted = scriptedProvider('anthropic', [
    // Through the shell: a tool is found by name after the built-ins and takes its place in a pipeline (7.4).
    reply(call('w1', 'shell', { command: `printf "tea 3\\ncake 4\\ntea 5\\n" > orders.txt && awk '${awkProgram}' orders.txt | sort > totals.txt && cat totals.txt` })),
    reply(call('w2', 'shell', { command: `sqlite3 shop.db "create table sold(item text, n int); insert into sold values ('tea', 8), ('cake', 4);" && sqlite3 shop.db "select item from sold order by n desc limit 1;"` })),
    // Directly: each argument reaches the tool as given, with nothing to quote, and standard input is the request's.
    reply(call('w3', 'run_command', { command: 'sqlite3', args: ['shop.db', 'select sum(n) from sold;'] }), call('w4', 'run_command', { command: 'awk', args: ['{ print NR ": " toupper($0) }'], stdin: "it's\nquoted\n" })),
    // A tool is held to the caller's paths like anything else, and there is no other program to find.
    reply(call('w5', 'shell', { command: `awk 'BEGIN { print "no" > "/self/x" }'; echo "status $?"` }), call('w6', 'run_command', { command: 'git', args: ['status'] })),
    reply(say('Done.')),
  ]);
  const opened = await open(tempDirectory('wasi'), config, scripted.provider);
  try {
    opened.session.send('Total the orders.', 'Next');
    const state = await settled(opened);
    assert.deepEqual(state.phase, { kind: 'Stopped', reason: { kind: 'Completed' } });
    const results = toolResults(scripted.requests[4]!.items);
    assert.equal(results[0], 'Ok: stdout:\ncake 4\ntea 8\n');
    assert.equal(await readFile(opened, '/workspace/totals.txt'), 'cake 4\ntea 8\n', 'what a tool wrote is in the workspace');
    assert.equal(results[1], 'Ok: stdout:\ntea\n', 'the database a tool made is there for the next run');
    assert.equal(results[2], 'Ok: stdout:\n12\n');
    assert.equal(results[3], "Ok: stdout:\n1: IT'S\n2: QUOTED\n");
    assert.match(results[4]!, /status 2/, '/self cannot be written by a tool either');
    assert.match(results[4]!, /awk: can't redirect to \/self\/x|awk: can't open file \/self\/x/);
    assert.match(results[5]!, /exit code 127/);
    assert.match(results[5]!, /git/);
    // A direct run is logged as the program it was, like any other (T3).
    const direct = log(opened).filter((event) => event.kind === 'tool_call' && event.invocation.kind === 'Exec' && event.invocation.program.kind === 'Wasi');
    assert.equal(direct.length, 3);
  } finally {
    await opened.workspace.terminate();
  }
});

test('configuration: a deadline that could expire while a program is still within its own limit is refused', async () => {
  const refused = async (change: (settings: { deadlines: { exec: number; workspaceOp: number }; processLimits: { wallMs: number }; processKillGraceMs: number }) => void): Promise<string> => {
    const settings = JSON.parse(config);
    change(settings);
    const scripted = scriptedProvider('anthropic', []);
    try {
      const opened = await open(tempDirectory('config'), JSON.stringify(settings), scripted.provider);
      await opened.workspace.terminate();
    } catch (cause) {
      return cause instanceof Error ? cause.message : 'not an error';
    }
    return 'accepted';
  };
  // A program may run for its time limit and is then given the grace before the host ends it.
  assert.match(await refused((s) => (s.deadlines.exec = s.processLimits.wallMs + s.processKillGraceMs)), /deadlines\.exec \(122000 ms\) must be greater than processLimits\.wallMs \+ processKillGraceMs \(122000 ms\)/);
  // A file operation can wait behind a running program for as long.
  assert.match(await refused((s) => (s.deadlines.workspaceOp = 30_000)), /deadlines\.workspaceOp \(30000 ms\) must be greater than/);
  assert.match(await refused((s) => delete (s as { processKillGraceMs?: number }).processKillGraceMs), /processKillGraceMs/);
});

test('a model call nobody waits for any more is abandoned: stopping the agent ends the request and it is not repeated', async () => {
  let calls = 0;
  let aborted = 0;
  const hanging: ModelProvider = {
    name: 'anthropic',
    call: (_request, context) => {
      calls++;
      return new Promise((resolve) => {
        context.signal.addEventListener('abort', () => {
          aborted++;
          // What an interrupted connection looks like: a failure that would otherwise be repeated.
          resolve({ ok: false, error: { kind: 'ProviderError', status: 0, detail: 'the request was aborted', retried: 0 } });
        });
      });
    },
  };
  const opened = await open(tempDirectory('abandon'), config, hanging);
  try {
    opened.session.send('Think for a long time.', 'Next');
    while (calls === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    opened.session.stop();
    const state = await settled(opened);
    assert.deepEqual(state.phase, { kind: 'Stopped', reason: { kind: 'UserStopped' } });
    // The session records the ended call's answer only once it has decided not to send it again: from then on nothing can repeat it.
    const late = (): boolean => log(opened).some((event) => event.kind === 'error' && event.error.kind === 'LateAnswer');
    while (!late() && calls === 1) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(aborted, 1, 'the request was ended');
    assert.equal(calls, 1, 'and was not sent again');
    assert.equal(mainState(opened).phase.kind, 'Stopped');
  } finally {
    await opened.workspace.terminate();
  }
});
