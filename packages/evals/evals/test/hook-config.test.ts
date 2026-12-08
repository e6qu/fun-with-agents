// The configuration of the hooks of 26.4: where a command hook may attach,
// that only a program hook may rewrite, and the hooks file, read once at start
// into the same declarations as the configuration's own hooks, with every
// field this design does not take refused and the reason given.

import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { err, ok } from '@fwa/core';
import type { Result } from '@fwa/core';
import { NO_HOOKS_FILE, describeConfigError, hooksFromFile, parseConfig, parseConfigWith, publicConfigJson } from '@fwa/runtime';
import type { ConfigError } from '@fwa/runtime';
import { hostToolRegistry } from '@fwa/host-node/assemble';
import { DEFAULT_EXAMPLE, call, exampleConfig, reply, say, scriptedProvider } from '../src/index.ts';
import { log, mainState, open, settled, tempDirectory, toolResults } from './support.ts';

const ANY = { kind: 'Any' } as const;
const FIXTURE = readFileSync(new URL('../src/fixtures/hooks-file.json', import.meta.url), 'utf8');

function configWith(hooks: readonly object[], hooksFile: object = { kind: 'None' }): string {
  const config = JSON.parse(exampleConfig({ ...DEFAULT_EXAMPLE, memory: 'NoMemory', extraHooks: hooks }));
  config.hooksFile = hooksFile;
  return JSON.stringify(config);
}

function problems(parsed: Result<unknown, ConfigError>): string {
  return parsed.ok ? '' : describeConfigError(parsed.error);
}

function fileProblems(text: string): string {
  const parsed = hooksFromFile(text);
  return parsed.ok ? '' : parsed.error.join('\n');
}

function commandHook(name: string, points: readonly string[], command: string): object {
  return { kind: 'Command', name, points, filter: { tools: ANY, roles: ANY, hosts: ANY }, command, timeout: { kind: 'RoleLimit' } };
}

const descriptors = hostToolRegistry().descriptors;

test('26.4: a hooks file in the other harness\'s form is read into command hooks, with its tool names and matchers turned into this harness\'s', () => {
  const parsed = hooksFromFile(FIXTURE);
  assert.ok(parsed.ok, parsed.ok ? '' : parsed.error.join('\n'));
  const only = (...values: string[]) => ({ tools: { kind: 'Only', values }, roles: ANY, hosts: ANY, stops: ANY, paths: ANY, prompts: 'All' });
  const every = { tools: ANY, roles: ANY, hosts: ANY, stops: ANY, paths: ANY, prompts: 'All' };
  assert.deepEqual(
    parsed.value.map((hook) => ({ name: hook.name, points: hook.points, filter: hook.filter, timeout: hook.timeout })),
    [
      { name: 'file-pretooluse-1-1', points: ['BeforeToolCall'], filter: only('shell'), timeout: { kind: 'Seconds', seconds: 30 } },
      { name: 'file-pretooluse-2-1', points: ['BeforeToolCall'], filter: only('write_file', 'edit_file'), timeout: { kind: 'RoleLimit' } },
      { name: 'file-posttooluse-1-1', points: ['AfterToolCall'], filter: only('write_file', 'edit_file'), timeout: { kind: 'Seconds', seconds: 5 } },
      { name: 'file-precompact-1-1', points: ['BeforeCompaction'], filter: every, timeout: { kind: 'RoleLimit' } },
      { name: 'file-stop-1-1', points: ['BeforeStop'], filter: every, timeout: { kind: 'Seconds', seconds: 60 } },
    ],
  );
  assert.ok(parsed.value.every((hook) => hook.kind === 'Command' && hook.command.length > 0));
});

test('26.4: what the hooks file holds that this design does not take is refused with the reason, and every problem is named', () => {
  const file = (hooks: object, extra: object = {}): string => JSON.stringify({ hooks, ...extra });
  const one = (event: string, hook: object, matcher?: string): string => file({ [event]: [{ ...(matcher === undefined ? {} : { matcher }), hooks: [hook] }] });
  const run = { type: 'command', command: 'exit 0' };
  const cases: readonly (readonly [string, RegExp])[] = [
    [one('PreToolUse', { type: 'http', url: 'https://hooks.example/check' }), /PreToolUse\[0\]\.hooks\[0\] is an HTTP hook; hooks here make no requests of their own/],
    [one('Stop', { type: 'prompt', prompt: 'Is the work done?' }), /is a "prompt" hook; a model's judgement at a hook is a decision hook here/],
    [one('Stop', { type: 'agent', prompt: 'Check the work.' }), /is a "agent" hook/],
    [one('PreToolUse', { ...run, async: true }), /\.async is not taken: a hook here is always awaited/],
    [one('PreToolUse', { ...run, statusMessage: 'Checking' }), /\.statusMessage is not taken/],
    [one('PreToolUse', { ...run, once: true }), /\.once is not taken/],
    [one('PreToolUse', { ...run, shell: 'zsh' }), /\.shell is not taken: a command hook runs in the realm's own shell \(T8\), never on the host/],
    [one('PermissionRequest', run), /event "PermissionRequest" has no hook point here/],
    [one('PreToolUse', run, 'Bash(git .*)'), /matcher "Bash\(git \.\*\)".* other regular expressions are not/],
    [one('PreToolUse', run, 'mcp__memory__write'), /names a tool of a server this harness does not have/],
    [one('SessionStart', run, 'startup'), /SessionStart\[0\] has a matcher, and SessionStart is not about a tool call/],
    [file({ Stop: [{ hooks: [run] }] }, { permissions: { allow: [] } }), /"permissions" is not taken: only "hooks" is read from this file/],
    ['{ not json', /is not JSON/],
  ];
  for (const [text, expected] of cases) assert.match(fileProblems(text), expected, text);
  // Two problems in one file are both named.
  const both = fileProblems(file({ PreToolUse: [{ hooks: [{ type: 'http', url: 'https://a.example' }] }], Elsewhere: [] }));
  assert.match(both, /HTTP hook/);
  assert.match(both, /event "Elsewhere"/);
});

test('26.4: the hooks file is read once at start, its hooks are checked as the configuration\'s own, and a host with no files refuses one', () => {
  const path = '/hooks/settings.json';
  const reader = (text: string) => (asked: string) => (asked === path ? ok(text) : err(`no file ${asked}`));
  const parsed = parseConfigWith(configWith([], { kind: 'File', path }), descriptors, reader(FIXTURE));
  assert.ok(parsed.ok, problems(parsed));
  const names = parsed.value.hooks.map((hook) => hook.name);
  assert.deepEqual(names.slice(-5), ['file-pretooluse-1-1', 'file-pretooluse-2-1', 'file-posttooluse-1-1', 'file-precompact-1-1', 'file-stop-1-1'], 'the file\'s hooks come after the configuration\'s');
  // A command at a point where a command hook may not attach is refused as in the configuration.
  const atStart = JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo hello' }] }] } });
  assert.match(problems(parseConfigWith(configWith([], { kind: 'File', path }), descriptors, reader(atStart))), /hook "file-sessionstart-1-1" is a command hook at SessionStart; a command hook attaches only at the tool-call, compaction and stop points/);
  assert.match(problems(parseConfigWith(configWith([], { kind: 'File', path: 'relative.json' }), descriptors, reader(FIXTURE))), /hooksFile\.path "relative\.json" must be an absolute path/);
  assert.match(problems(parseConfigWith(configWith([], { kind: 'File', path: '/elsewhere.json' }), descriptors, reader(FIXTURE))), /no file \/elsewhere\.json/);
  assert.match(problems(parseConfig(configWith([], { kind: 'File', path }), descriptors)), /this host reads no hooks file/);
  assert.equal(NO_HOOKS_FILE(path).ok, false);
});

test('26.4: a command hook attaches only at the tool-call, compaction and stop points, and its command is not shown in the public configuration', () => {
  assert.match(problems(parseConfig(configWith([commandHook('on-prompt', ['UserPromptSubmit'], 'echo hi')]), descriptors)), /hook "on-prompt" is a command hook at UserPromptSubmit/);
  assert.match(problems(parseConfig(configWith([commandHook('on-model', ['BeforeModelCall'], 'echo hi')]), descriptors)), /hook "on-model" is a command hook at BeforeModelCall/);
  assert.match(problems(parseConfig(configWith([commandHook('blank', ['BeforeStop'], '  ')]), descriptors)), /hook "blank": command is empty/);
  const parsed = parseConfig(configWith([commandHook('stop-check', ['BeforeStop', 'SubagentStop', 'AfterCompaction'], 'echo secret-looking-command')]), descriptors);
  assert.ok(parsed.ok, problems(parsed));
  assert.doesNotMatch(publicConfigJson(parsed.value), /secret-looking-command/);
});

test('H1, L5: the public configuration shows a decision hook by name, with neither its question nor its probes\' questions', () => {
  const parsed = parseConfig(readFileSync(new URL('../../../../examples/config.decision-models.json', import.meta.url), 'utf8'), descriptors);
  assert.ok(parsed.ok, problems(parsed));
  const probed = parsed.value.hooks.find((hook) => hook.kind === 'Decision' && hook.probes.length > 0);
  assert.ok(probed !== undefined && probed.kind === 'Decision');
  const shown = publicConfigJson(parsed.value);
  assert.match(shown, new RegExp(`"name":"${probed.name}"`));
  for (const question of [probed.question, ...probed.probes.map((probe) => probe.question)]) {
    for (const text of [question.instructions, question.yes, question.no]) assert.ok(!shown.includes(JSON.stringify(text).slice(1, -1)), `shown: ${text}`);
  }
});

test('DM1: a decision hook\'s probes, rule and budget, and a service\'s cached and cache-write prices, have no default: a missing one is named, and null states a price the service does not offer', () => {
  const text = readFileSync(new URL('../../../../examples/config.decision-models.json', import.meta.url), 'utf8');
  for (const field of ['probes', 'rule', 'budget']) {
    const config = JSON.parse(text);
    const at = config.hooks.findIndex((hook: { kind: string }) => hook.kind === 'Decision');
    delete config.hooks[at][field];
    assert.equal(problems(parseConfig(JSON.stringify(config), descriptors)), `configuration: $.hooks[${at}].${field}: expected a value, found nothing`, field);
  }
  for (const field of ['cachedInputPerMillion', 'cacheWritePerMillion']) {
    const config = JSON.parse(text);
    delete config.decisions.services[0].pricing[field];
    assert.equal(problems(parseConfig(JSON.stringify(config), descriptors)), `configuration: $.decisions.services[0].pricing.${field}: expected a value, found nothing`, field);
  }
  const parsed = parseConfig(text, descriptors);
  assert.ok(parsed.ok && parsed.value.decisions.kind === 'On', problems(parsed));
  const priced = parsed.value.decisions.services.map((service) => [service.name, service.pricing.cachedInputPerMillion, service.pricing.cacheWritePerMillion]);
  assert.deepEqual(priced.find(([name]) => name === 'luna'), ['luna', { kind: 'Some', value: 10_000 }, { kind: 'Some', value: 125_000 }]);
  assert.deepEqual(priced.find(([name]) => name === 'jev'), ['jev', { kind: 'None' }, { kind: 'None' }]);
  assert.match(text, /"cachedInputPerMillion": null/);
});

test('26.4: a decision hook cannot rewrite a call: only a program hook can, so a decision hook\'s onYes of Rewrite is refused', () => {
  const config = JSON.parse(readFileSync(new URL('../../../../examples/config.decisions.json', import.meta.url), 'utf8'));
  const decision = config.hooks.find((hook: { kind: string }) => hook.kind === 'Decision');
  decision.onYes = { kind: 'Rewrite', reason: 'safer', arguments: {} };
  assert.match(problems(parseConfig(JSON.stringify(config), descriptors)), /onYes/);
});

test('26.4: a session started with a hooks file runs its command hooks in the realm', async () => {
  const directory = tempDirectory('hooks-file-session');
  const path = join(directory, 'hooks.json');
  writeFileSync(path, FIXTURE);
  const scripted = scriptedProvider('anthropic', [reply(call('c1', 'write_file', { path: '.env', content: 'KEY=1' }), call('c2', 'write_file', { path: 'notes.md', content: 'notes' })), reply(say('Done.'))]);
  const opened = await open(directory, configWith([], { kind: 'File', path }), scripted.provider);
  try {
    opened.session.send('Write files.', 'Next');
    await settled(opened);
    assert.equal(mainState(opened).phase.kind, 'Stopped');
    const results = toolResults(scripted.requests[1]!.items);
    assert.equal(results[0], 'Error: denied by hook "file-pretooluse-2-1": The .env file is not edited by the agent');
    assert.match(results[1]!, /^Ok: /);
    const told = scripted.requests[1]!.items.flatMap((item) => (item.kind === 'Note' ? [item.text] : []));
    assert.ok(told.includes('[hook file-posttooluse-1-1] Remember to run the tests for the file you changed.'));
    assert.ok(log(opened).some((event) => event.kind === 'hook_call' && event.hook.hook === 'file-stop-1-1'));
  } finally {
    await opened.workspace.terminate();
  }
});
