import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ActorId, OFFLOAD_DIRECTORY } from '@fwa/core';
import { DEFAULT_EXAMPLE, call, exampleConfig, reply, say, scriptedProviderByAgent } from '../src/index.ts';
import { log, open, readFile, settled, tempDirectory, text, toolResults } from './support.ts';

const config = exampleConfig(DEFAULT_EXAMPLE);

const brief = {
  role: 'implementer',
  objective: 'Create /workspace/lib/greet.py with a function greet(name) returning "hello, <name>".',
  context: [{ kind: 'Note', text: 'The project is plain Python with no dependencies.' }],
  boundaries: { kind: 'WriteScope', paths: ['/workspace/lib'] },
  output: { kind: 'Text' },
  acceptance: [{ kind: 'Executable', name: 'greet-works', language: 'Python', code: 'import sys\nsys.path.insert(0, "lib")\nfrom greet import greet\nassert greet("ada") == "hello, ada"' }],
  step_cap: 6,
  budget: { tokens: 100000, spend_micro_usd: 2000000, wall_ms: 120000 },
};

test('M4: a parent hands a task to a subagent, waits for it, and merges its verified work', async () => {
  const scripted = scriptedProviderByAgent('anthropic', {
    main: [
      reply(call('m1', 'make_dir', { path: 'lib' }), call('m2', 'write_file', { path: 'README.md', content: 'A greeting library.' })),
      reply(call('m3', 'spawn', brief)),
      reply(call('m4', 'wait', { children: ['main.1'] })),
      reply(call('m5', 'diff_child', { child: 'main.1' }), call('m6', 'merge_child', { child: 'main.1' })),
      reply(call('m7', 'run_python', { code: 'import sys\nsys.path.insert(0, "lib")\nfrom greet import greet\nprint(greet("world"))' })),
      reply(say('The subagent wrote greet.py; I merged it and it works.')),
    ],
    'main.1': [
      reply(call('s1', 'write_file', { path: 'lib/greet.py', content: 'def greet(name):\n    return "hello, " + name\n' }), call('s2', 'write_file', { path: 'README.md', content: 'hijacked' })),
      reply(say('greet.py is written.')),
    ],
  });
  const opened = await open(tempDirectory('subagents'), config, scripted.provider);
  try {
    opened.session.send('Add a greeting function, using a subagent.', 'Next');
    const state = await settled(opened, 90_000);
    assert.deepEqual(state.phase, { kind: 'Stopped', reason: { kind: 'Completed' } });

    // The child started from its brief, in its own layer, and could not write outside its scope (MA14).
    const child = scripted.requestsOf('main.1');
    assert.ok(child[0]!.items[0]!.kind === 'User' && /# Task\n\nCreate \/workspace\/lib\/greet\.py/.test(child[0]!.items[0]!.text));
    assert.match(toolResults(child[1]!.items)[1]!, /^Error: denied: \/workspace\/README\.md is outside this task's write scope/);
    assert.match(child[0]!.system, /in the role "implementer"/);

    // The parent saw one distilled result, marked verified by the executable check, never the child's transcript (MA5, MA13).
    const main = scripted.requestsOf('main');
    const afterWait = main[3]!.items;
    const result = afterWait.find((item) => item.kind === 'Data' && item.label.startsWith('Result from main.1'));
    assert.ok(result?.kind === 'Data');
    assert.match(result.label, /verified by: greet-works/);
    assert.equal(text(result.content.bytes), 'greet.py is written.');
    assert.equal(JSON.stringify(afterWait).includes('hijacked'), false, 'nothing of the child\'s conversation reaches the parent');

    // Before the merge the parent's layer did not have the file; after it, it does, and it runs.
    const merged = toolResults(main[4]!.items);
    assert.match(merged[merged.length - 2]!, /^Ok: added \/workspace\/lib\/greet\.py/);
    assert.match(merged[merged.length - 1]!, /^Ok: added \/workspace\/lib\/greet\.py/);
    assert.equal(toolResults(main[5]!.items).at(-1), 'Ok: stdout:\nhello, world\n');
    assert.equal(await readFile(opened, '/workspace/README.md'), 'A greeting library.');

    // Every conversation and the links between them are in the directory (G1, G2, 21.2).
    const directory = opened.session.directoryState();
    assert.deepEqual(directory.conversations.map((entry) => [entry.id, entry.role, entry.state]).sort(), [
      ['main', 'lead', 'Completed'],
      ['main.1', 'implementer', 'Completed'],
    ]);
    assert.deepEqual(directory.links.map((link) => [link.link, link.source, link.target]).sort(), [
      ['spawned', 'main', 'main.1'],
      ['workspace_base', 'main.1', 'main'],
    ]);
    // The child's whole conversation stays viewable (G1).
    const childId = ActorId.parse('main.1');
    assert.ok(childId.ok);
    const childLog = opened.session.read(childId.value, 0, Number.MAX_SAFE_INTEGER).map((event) => event.kind);
    assert.ok(childLog.includes('policy_denied') && childLog.includes('stopped'));
  } finally {
    await opened.workspace.terminate();
  }
});

test('M7, L4: a role a parent can start with tools may reach no host and carry no secret its parent cannot', async () => {
  // The child's tools are narrowed to the lead's, but its requests leave as its own role. Were the
  // implementer allowed a host the lead is not, the lead could reach it by spawning one.
  const widened = JSON.parse(config);
  const implementer = widened.roles.find((role: { name: string }) => role.name === 'implementer');
  implementer.tools.push('web_fetch');
  widened.egress.rules.push({ id: 'internal', roles: ['implementer'], host: 'internal.example.org', methods: ['GET'], pathPrefix: '/' });
  widened.egress.bindings.push({ secret: 'model-key', hosts: ['internal.example.org'], requests: { kind: 'Every' }, attach: { kind: 'Header', header: 'authorization', prefix: 'Bearer ' }, roles: ['implementer'] });
  let opened: Awaited<ReturnType<typeof open>> | undefined;
  try {
    opened = await open(tempDirectory('widened'), JSON.stringify(widened), scriptedProviderByAgent('anthropic', {}).provider);
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    assert.match(message, /egress rule "internal" allows role "implementer" GET at internal\.example\.org, which role "lead" may not send/);
    assert.match(message, /secret "model-key" is bound to internal\.example\.org for role "implementer" and not for role "lead"/);
    return;
  } finally {
    await opened?.workspace.terminate();
  }
  assert.fail('a configuration that lets a child reach more than its parent was accepted');
});

test('C4, MA4: offloaded output is kept per agent; merging a child that offloaded neither replaces the parent\'s nor counts as a change', async () => {
  // Both outputs are larger than the configured offload size, so each agent's result is written to a file.
  const big = (letter: string): string => `print("${letter}" * 40000)`;
  const scripted = scriptedProviderByAgent('anthropic', {
    main: [
      reply(call('m1', 'run_python', { code: big('a') }), call('m0', 'make_dir', { path: 'lib' })),
      reply(call('m2', 'spawn', brief)),
      reply(call('m3', 'wait', { children: ['main.1'] })),
      reply(call('m4', 'merge_child', { child: 'main.1' })),
      reply(say('Merged.')),
    ],
    'main.1': [
      reply(call('s1', 'run_python', { code: big('b') }), call('s2', 'write_file', { path: 'lib/greet.py', content: 'def greet(name):\n    return "hello, " + name\n' })),
      reply(say('greet.py is written.')),
    ],
  });
  const opened = await open(tempDirectory('offload-merge'), config, scripted.provider);
  try {
    opened.session.send('Add a greeting function, using a subagent.', 'Next');
    const state = await settled(opened, 90_000);
    assert.deepEqual(state.phase, { kind: 'Stopped', reason: { kind: 'Completed' } });
    const offloaded = (result: string): string => {
      const found = /The full output is in (\S+); read the part you need/.exec(result);
      assert.ok(found !== null, `no offload note in: ${result.slice(-200)}`);
      return found[1]!;
    };
    const mine = offloaded(toolResults(scripted.requestsOf('main')[1]!.items)[0]!);
    const theirs = offloaded(toolResults(scripted.requestsOf('main.1')[1]!.items)[0]!);
    assert.match(mine, /^\/\.agent\/offload\/main-\d+\.txt$/);
    assert.match(theirs, /^\/\.agent\/offload\/main\.1-\d+\.txt$/);

    // The merge carried the child's work, and the parent's offloaded output is still its own.
    assert.match(toolResults(scripted.requestsOf('main')[4]!.items).at(-1)!, /^Ok: .*\/workspace\/lib\/greet\.py/s);
    assert.match(await readFile(opened, mine), /a{40000}/);
    assert.match(await readFile(opened, theirs), /b{40000}/);

    // No result of the parent reports an offloaded file as changed: the trajectory audit would take it for an edited log (17.4).
    const changed = log(opened).flatMap((event) => (event.kind === 'tool_result' && event.outcome.kind === 'Succeeded' ? event.outcome.changes.map((change) => String(change.path)) : []));
    assert.ok(changed.includes('/workspace/lib/greet.py'));
    assert.deepEqual(changed.filter((path) => path.startsWith(`${OFFLOAD_DIRECTORY}/`)), []);
  } finally {
    await opened.workspace.terminate();
  }
});
