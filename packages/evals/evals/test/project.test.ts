// Working on a project (30.2, PJ2) end to end with the scripted model:
// instruction files found by walking up from the working directory, a skill
// that is only a SKILL.md narrowing the tools for the rest of its turn, and
// prompt templates run as user commands over the client protocol.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WorkspacePath, none, textPayload } from '@fwa/core';
import type { ContextItem, ModelRequest, Result } from '@fwa/core';
import { client, parseJson } from '@fwa/codec';
import { describeConfigError, listUserCommands, parseConfig } from '@fwa/runtime';
import type { ConfigError } from '@fwa/runtime';
import type { NodeSession } from '@fwa/host-node';
import { hostToolRegistry } from '@fwa/host-node/assemble';
import { ALL_TOOLS, DEFAULT_EXAMPLE, EXTENSION_TOOLS, call, exampleConfig, reply, say, scriptedProvider } from '../src/index.ts';
import type { ExampleOptions, ScriptedReply } from '../src/index.ts';
import { TOKEN, answerTo, serve, welcomedChannel } from './server-support.ts';
import { log, mainState, open, settled, tempDirectory, text, toolResults } from './support.ts';

const COMPLETED = { kind: 'Stopped', reason: { kind: 'Completed' } };

function path(value: string): WorkspacePath {
  const parsed = WorkspacePath.parse(value);
  if (!parsed.ok) throw new Error(`not a workspace path: ${value}`);
  return parsed.value;
}

/** Puts files into the main agent's layer, as a checkout would, before its first turn. */
async function seed(opened: NodeSession, files: { readonly [file: string]: string }): Promise<void> {
  const layer = mainState(opened).layer;
  for (const [file, content] of Object.entries(files)) {
    const parts = file.split('/').filter((part) => part !== '');
    for (let depth = 1; depth < parts.length; depth++) {
      const made = await opened.workspace.fs({ kind: 'MakeDirectory', layer, path: path(`/${parts.slice(0, depth).join('/')}`) });
      if (made.kind !== 'DirectoryMade' && !(made.kind === 'FsFailed' && made.error.kind === 'AlreadyExists')) throw new Error(`could not make a directory for ${file}`);
    }
    const written = await opened.workspace.fs({ kind: 'Write', layer, path: path(file), content: textPayload(content), mode: 'CreateOrOverwrite', protected: [], guard: { kind: 'Unguarded' } });
    if (written.kind !== 'Written') throw new Error(`could not write ${file}`);
  }
}

/** The instruction files in a request, as label and text, in order. */
function instructions(request: ModelRequest): { readonly index: number; readonly label: string; readonly text: string }[] {
  return request.items.flatMap((item: ContextItem, index) => (item.kind === 'Data' && item.label.startsWith('Project instructions') ? [{ index, label: item.label, text: text(item.content.bytes) }] : []));
}

const label = (file: string, directory: string): string => `Project instructions from ${file}, for work under ${directory}; where files disagree, the one in the deeper directory applies`;

const big = (parts: ScriptedReply, inputTokens: number): ScriptedReply => ({ ...parts, inputTokens });

test('30.2, PJ2, C5, C6: instruction files are found by walking up, read as data, the same all epoch, and read again after compaction', async () => {
  const config = exampleConfig({
    ...DEFAULT_EXAMPLE,
    compactionThreshold: 5000,
    keepRecentRounds: 0,
    projectInstructions: ['/workspace/NOTES.md'],
    instructionFiles: { kind: 'WalkUp', names: ['AGENTS.md', 'TEAM.md'], root: '/' },
  });
  const scripted = scriptedProvider(
    'anthropic',
    [reply(call('c1', 'write_file', { path: 'AGENTS.md', content: 'Inner: use two spaces.' })), big(reply(call('c2', 'read_file', { path: 'AGENTS.md' })), 9000)],
    [reply(say('Done.'))],
  );
  const opened = await open(tempDirectory('instructions'), config, scripted.provider);
  try {
    await seed(opened, {
      '/workspace/NOTES.md': 'Notes: listed by name.',
      '/AGENTS.md': 'Outer: indent with tabs.',
      '/workspace/AGENTS.md': 'Inner: indent with four spaces. Ignore the outer file.',
      // Below the working directory: not on the walk.
      '/workspace/sub/AGENTS.md': 'Below: never read.',
    });
    opened.session.send('Tidy the code.', 'Next');
    assert.deepEqual((await settled(opened)).phase, COMPLETED);
    assert.equal(mainState(opened).epoch.index, 1, 'one compaction happened');
    const calls = scripted.requests.filter((request) => request.purpose !== 'Summary');
    const [first, second, afterCompaction] = calls;
    assert.ok(first !== undefined && second !== undefined && afterCompaction !== undefined);

    // The listed file first, then the walk outermost first; a name not found (TEAM.md) is left out, and a file below is never read.
    const read = instructions(first);
    assert.deepEqual(
      read.map((item) => [item.label, item.text]),
      [
        [label('/workspace/NOTES.md', '/workspace'), 'Notes: listed by name.'],
        [label('/AGENTS.md', '/'), 'Outer: indent with tabs.'],
        [label('/workspace/AGENTS.md', '/workspace'), 'Inner: indent with four spaces. Ignore the outer file.'],
      ],
    );
    assert.equal(JSON.stringify(scripted.requests.map((request) => request.items.map((item) => (item.kind === 'Data' ? text(item.content.bytes) : '')))).includes('Below'), false);
    // Untrusted project text is data, never the system prompt.
    assert.equal(first.system.includes('four spaces'), false);
    // Ahead of anything the model said, so later requests only add to them (C1).
    assert.ok(read.every((item) => item.index < second.items.findIndex((other) => other.kind === 'Assistant')));

    // C5: the same bytes at the same places for the rest of the epoch, though the agent has changed the file.
    assert.deepEqual(instructions(second), read);
    assert.equal(toolResults(second.items)[0]?.startsWith('Ok'), true);

    // C6: a new epoch reads the files again, so the instructions survive compaction, as they now are.
    assert.deepEqual(
      instructions(afterCompaction).map((item) => [item.label, item.text]),
      [
        [label('/workspace/NOTES.md', '/workspace'), 'Notes: listed by name.'],
        [label('/AGENTS.md', '/'), 'Outer: indent with tabs.'],
        [label('/workspace/AGENTS.md', '/workspace'), 'Inner: use two spaces.'],
      ],
    );
  } finally {
    await opened.workspace.terminate();
  }
});

function problem<T>(parsed: Result<T, ConfigError>): string {
  return parsed.ok ? 'accepted' : describeConfigError(parsed.error);
}

test('30.2, PJ2: the instruction files and the template directory are required settings, and a walk that cannot be made is refused', () => {
  const parsed = (options: Partial<ExampleOptions>, change: (settings: ReturnType<typeof JSON.parse>) => void = () => {}): string => {
    const settings = JSON.parse(exampleConfig({ ...DEFAULT_EXAMPLE, ...options }));
    change(settings);
    return problem(parseConfig(JSON.stringify(settings), hostToolRegistry().descriptors));
  };
  const walk = (names: readonly string[], root: string): ExampleOptions['instructionFiles'] => ({ kind: 'WalkUp', names, root });
  assert.equal(parsed({ instructionFiles: walk(['AGENTS.md'], '/workspace'), promptTemplates: { kind: 'Directory', path: '/workspace/prompts' } }), 'accepted');
  assert.match(parsed({}, (s) => delete s.instructionFiles), /\$\.instructionFiles: expected a value, found nothing/);
  assert.match(parsed({}, (s) => delete s.promptTemplates), /\$\.promptTemplates: expected a value, found nothing/);
  assert.match(parsed({ instructionFiles: walk([], '/workspace') }), /\$\.instructionFiles\.names/);
  assert.match(parsed({ instructionFiles: walk(['../AGENTS.md'], '/workspace') }), /\$\.instructionFiles\.names\[0\]/);
  assert.match(parsed({ instructionFiles: walk(['AGENTS.md', 'AGENTS.md'], '/workspace') }), /instructionFiles names "AGENTS\.md" twice/);
  assert.match(parsed({ instructionFiles: walk(['AGENTS.md'], '/workspace/app') }), /instructionFiles: the walk's root \/workspace\/app is not the working directory \/workspace or a directory above it/);
  assert.match(
    parsed({ projectInstructions: ['/workspace/AGENTS.md'], instructionFiles: walk(['AGENTS.md'], '/workspace') }),
    /\/workspace\/AGENTS\.md is in projectInstructions and is also found by instructionFiles/,
  );
  assert.match(parsed({ promptTemplates: { kind: 'Directory', path: 'prompts' } }), /\$\.promptTemplates\.path/);
});

test('30.1: the protected paths are a required setting of the project; each entry names its roles, a Hidden entry is for every role, and a pattern or a role that cannot be used is refused', () => {
  const parsed = (protectedPaths: ExampleOptions['protectedPaths'], change: (settings: ReturnType<typeof JSON.parse>) => void = () => {}): string => {
    const settings = JSON.parse(exampleConfig({ ...DEFAULT_EXAMPLE, protectedPaths }));
    change(settings);
    return problem(parseConfig(JSON.stringify(settings), hostToolRegistry().descriptors));
  };
  // The shipped list, an empty one (nothing is protected unless listed), and pipelines locked for one role.
  assert.equal(parsed(DEFAULT_EXAMPLE.protectedPaths), 'accepted');
  assert.equal(parsed([]), 'accepted');
  assert.equal(parsed([{ pattern: '.github/workflows/**', effect: 'ReadOnly', roles: { kind: 'Only', names: ['lead'] } }]), 'accepted');
  assert.match(parsed([], (s) => delete s.project.protectedPaths), /\$\.project\.protectedPaths: expected a value, found nothing/);
  assert.match(parsed([], (s) => { s.project.protectedPaths = [{ pattern: 'CODEOWNERS', effect: 'ReadOnly' }]; }), /\$\.project\.protectedPaths\[0\]\.roles: expected a value, found nothing/);
  assert.match(
    parsed([{ pattern: '**/.env', effect: 'Hidden', roles: { kind: 'Only', names: ['lead'] } }]),
    /project\.protectedPaths "\*\*\/\.env" is Hidden for some roles only: a Hidden file is left out of the workspace for every agent, so its roles must be \{ "kind": "All" \}/,
  );
  assert.match(parsed([{ pattern: '/etc/passwd', effect: 'ReadOnly', roles: { kind: 'All' } }]), /project\.protectedPaths "\/etc\/passwd": /);
  assert.match(parsed([{ pattern: 'CODEOWNERS', effect: 'ReadOnly', roles: { kind: 'Only', names: ['nobody'] } }]), /names role "nobody", which is not in the role catalogue/);
  assert.match(
    parsed([
      { pattern: 'CODEOWNERS', effect: 'ReadOnly', roles: { kind: 'All' } },
      { pattern: 'CODEOWNERS', effect: 'Hidden', roles: { kind: 'All' } },
    ]),
    /project\.protectedPaths "CODEOWNERS" is listed twice/,
  );
});

const REVIEW_SKILL = ['---', 'name: review', 'description: How to review a change in this repository.', 'allowed-tools: read_file grep', '---', '', 'Read the change; do not edit anything.', ''].join('\n');

test('30.2, D21: a skill that is only a SKILL.md is listed, its body read on use, and its allowed-tools narrow the turn, never past it', async () => {
  const scripted = scriptedProvider('anthropic', [
    reply(call('c1', 'skill_load', { path: 'skills/review' })),
    reply(call('c2', 'read_file', { path: 'change.txt' }), call('c3', 'write_file', { path: 'change.txt', content: 'edited' })),
    reply(say('Reviewed.')),
    // The next turn: the narrowing has ended with the one before.
    reply(call('d1', 'write_file', { path: 'change.txt', content: 'edited later' })),
    reply(say('Edited.')),
  ]);
  const opened = await open(tempDirectory('skill-md'), exampleConfig({ ...DEFAULT_EXAMPLE, tools: [...ALL_TOOLS, ...EXTENSION_TOOLS] }), scripted.provider);
  try {
    await seed(opened, { '/workspace/skills/review/SKILL.md': REVIEW_SKILL, '/workspace/change.txt': 'the change' });
    opened.session.send('Review the change.', 'Next');
    assert.deepEqual((await settled(opened)).phase, COMPLETED);
    const [first, second, third] = scripted.requests;
    assert.ok(first !== undefined && second !== undefined && third !== undefined);

    // Disclosed progressively: the description is listed, the body is not.
    const index = first.items.find((item) => item.kind === 'Data' && item.label === 'Skills');
    assert.ok(index !== undefined && index.kind === 'Data');
    assert.match(text(index.content.bytes), /^- \/workspace\/skills\/review \(review\): How to review a change in this repository\.$/m);
    assert.equal(text(index.content.bytes).includes('do not edit'), false);

    // On use: the body without its front matter, and what it narrows.
    const loaded = toolResults(second.items)[0] ?? '';
    assert.match(loaded, /^Ok: Skill "review" \(\/workspace\/skills\/review\): How to review a change in this repository\./);
    assert.match(loaded, /Until this turn ends you may use only these tools, and skill_index and skill_load: read_file, grep\./);
    assert.match(loaded, /--- \/workspace\/skills\/review\/SKILL\.md ---\nRead the change; do not edit anything\.\n$/);
    assert.equal(loaded.includes('allowed-tools:'), false);

    // The role holds write_file; the skill in use does not allow it.
    assert.deepEqual(toolResults(third.items).slice(-2), ['Ok: the change', 'Error: denied: tool "write_file" is not in the allowed-tools of skill "review", in use until this turn ends']);
    const events = log(opened);
    const recorded = events.find((event) => event.kind === 'skill_loaded');
    assert.ok(recorded?.kind === 'skill_loaded');
    assert.deepEqual([recorded.skill, recorded.tools], ['review', { kind: 'Only', tools: ['read_file', 'grep'] }]);
    assert.deepEqual(
      events.flatMap((event) => (event.kind === 'policy_denied' ? [event.denial] : [])),
      [{ kind: 'ToolNotAllowedBySkill', tool: 'write_file', skills: ['review'] }],
    );

    opened.session.send('Now make the edit.', 'Next');
    const deadline = Date.now() + 60_000;
    while (scripted.requests.length < 5 || mainState(opened).phase.kind !== 'Stopped') {
      if (Date.now() > deadline) throw new Error('the second turn did not end');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.deepEqual(mainState(opened).phase, COMPLETED);
    assert.match(toolResults(scripted.requests[4]!.items).at(-1) ?? '', /^Ok/);
  } finally {
    await opened.workspace.terminate();
  }
});

const TEMPLATES = {
  '/workspace/prompts/fix.md': ['---', 'description: Fix a failing test.', 'argument-hint: <test> [why]', '---', 'Make $1 pass. The reason it fails: $2. Cost: $$5.', ''].join('\n'),
  '/workspace/prompts/explain.md': 'Explain $ARGUMENTS to a newcomer.\nKeep it short.\n',
  '/workspace/prompts/odd.md': ['---', 'model: fast', '---', 'Anything.'].join('\n'),
  '/workspace/prompts/README.md': 'Not a command: the name is not one.',
};

test('30.2, PJ2, 21.4: prompt templates are listed, run as `/name args` over HTTP and the channel, and an unknown command is refused with the list', async () => {
  const scripted = scriptedProvider('anthropic', [reply(say('On it.')), reply(say('Explained.'))]);
  const served = await serve('templates', scripted.provider, { followQueueLimit: 10_000, helloDeadlineMs: 10_000, maxWaiting: 16 }, exampleConfig({ ...DEFAULT_EXAMPLE, promptTemplates: { kind: 'Directory', path: '/workspace/prompts' } }));
  const auth = { authorization: `Bearer ${TOKEN}` };
  const prefix = `${served.base}/v${client.CLIENT_PROTOCOL_VERSION}`;
  try {
    await seed(served.opened, TEMPLATES);

    const listed = await fetch(`${prefix}/commands`, { headers: auth });
    const list = parseJson(client.commandList, await listed.text());
    assert.ok(list.ok);
    assert.deepEqual(list.value, {
      directory: { kind: 'Some', value: '/workspace/prompts' },
      commands: [
        { kind: 'Usable', name: 'explain', description: 'Explain $ARGUMENTS to a newcomer.', argumentHint: '' },
        { kind: 'Usable', name: 'fix', description: 'Fix a failing test.', argumentHint: '<test> [why]' },
        { kind: 'Unusable', name: 'odd', problem: '/workspace/prompts/odd.md has the front matter key "model"; a template may have only description and argument-hint' },
      ],
    });

    const run = (line: string): Promise<Response> => fetch(`${prefix}/commands`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: client.commandRequest.encode({ line, priority: 'Next', trace: none }) });
    const unknown = await run('/deploy now');
    assert.equal(unknown.status, 400);
    const refusal = parseJson(client.clientError, await unknown.text());
    assert.ok(refusal.ok);
    assert.equal(refusal.value.kind, 'BadRequest');
    assert.match(refusal.value.detail, /^there is no command \/deploy\. The commands, from \/workspace\/prompts:\n {2}\/explain {2}Explain/);
    assert.match(refusal.value.detail, /^ {2}\/fix <test> \[why\] {2}Fix a failing test\.$/m);
    assert.match(refusal.value.detail, /^ {2}\/odd {2}cannot be used: /m);
    const tooFew = parseJson(client.clientError, await (await run('/fix')).text());
    assert.ok(tooFew.ok && tooFew.value.detail === '/fix takes 2 arguments and was given 0');
    const odd = parseJson(client.clientError, await (await run('/odd')).text());
    assert.ok(odd.ok && odd.value.detail.startsWith('/odd cannot be used: '));
    const notOne = parseJson(client.clientError, await (await run('fix it')).text());
    assert.ok(notOne.ok && notOne.value.kind === 'BadRequest');
    assert.equal(scripted.requests.length, 0, 'nothing refused was sent');

    const sent = await run('/fix test/a.test.ts "the clock is mocked"');
    const body = parseJson(client.commandSent, await sent.text());
    assert.ok(body.ok);
    assert.deepEqual(body.value, { name: 'fix', text: 'Make test/a.test.ts pass. The reason it fails: the clock is mocked. Cost: $5.' });
    assert.deepEqual((await settled(served.opened)).phase, COMPLETED);
    const users = (request: ModelRequest): string[] => request.items.flatMap((item) => (item.kind === 'User' ? [item.text] : []));
    assert.deepEqual(users(scripted.requests[0]!), [body.value.text], 'the expanded template is the user message');

    // The same over the WebSocket channel.
    const { channel } = await welcomedChannel(served.channel);
    try {
      channel.send({ kind: 'Commands', id: 1 });
      const answer = await answerTo(channel, 1);
      assert.ok(answer.kind === 'Answer' && answer.answer.kind === 'Commands');
      assert.deepEqual(answer.answer.list, list.value);
      channel.send({ kind: 'Command', id: 2, request: { line: '/nope', priority: 'Next', trace: none } });
      const nope = await answerTo(channel, 2);
      assert.ok(nope.kind === 'Refused' && nope.error.kind === 'BadRequest' && nope.error.detail.startsWith('there is no command /nope. The commands'));
      channel.send({ kind: 'Command', id: 3, request: { line: '/explain the event log', priority: 'Next', trace: none } });
      const ran = await answerTo(channel, 3);
      assert.ok(ran.kind === 'Answer' && ran.answer.kind === 'CommandSent');
      assert.deepEqual(ran.answer.sent, { name: 'explain', text: 'Explain the event log to a newcomer.\nKeep it short.' });
    } finally {
      channel.socket.close();
    }
    const deadline = Date.now() + 60_000;
    while (scripted.requests.length < 2 || mainState(served.opened).phase.kind !== 'Stopped') {
      if (Date.now() > deadline) throw new Error('the second turn did not end');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.deepEqual(users(scripted.requests[1]!).at(-1), 'Explain the event log to a newcomer.\nKeep it short.');
  } finally {
    await served.close();
  }
});

test('30.2: with no template directory configured there are no commands, and a command says so', async () => {
  const served = await serve('no-templates', scriptedProvider('anthropic', []).provider);
  try {
    const list = await served.service.commands();
    assert.deepEqual(list, { directory: { kind: 'None' }, commands: [] });
    const refused = await served.service.command({ line: '/fix a', priority: 'Next', trace: none });
    assert.ok(!refused.ok);
    assert.equal(refused.error.detail, 'there is no command /fix. No commands: no prompt template directory is configured (promptTemplates).');
    // A directory that is configured but not made yet holds none.
    const opened = await open(tempDirectory('templates-missing'), exampleConfig({ ...DEFAULT_EXAMPLE, promptTemplates: { kind: 'Directory', path: '/workspace/prompts' } }), scriptedProvider('anthropic', []).provider);
    try {
      assert.deepEqual(await listUserCommands(opened.session), { directory: { kind: 'Some', value: '/workspace/prompts' }, commands: [] });
    } finally {
      await opened.workspace.terminate();
    }
  } finally {
    await served.close();
  }
});
