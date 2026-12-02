import assert from 'node:assert/strict';
import { test } from 'node:test';
import { UNSCOPED, describeDenial, expandTemplate, instructionFilePaths, instructionLabel, narrowScope, parseUserCommand, scopeAllows, userLine, splitArguments, textPayload } from '../src/index.ts';
import type { AgentEvent, Effect, SkillTools, ToolInvocation } from '../src/index.ts';
import { Driver, TOOLS, descriptor, leadRole, lookup, parameters, path, read, statted, tool, use, write } from './support.ts';

test('30.2: the instruction walk reads the configured names from the root down to the working directory, outermost first', () => {
  const walk = instructionFilePaths(path('/workspace/app/web'), { kind: 'WalkUp', names: ['AGENTS.md', 'CLAUDE.local.md'], root: path('/workspace') });
  assert.deepEqual(walk, {
    ok: true,
    value: ['/workspace/AGENTS.md', '/workspace/CLAUDE.local.md', '/workspace/app/AGENTS.md', '/workspace/app/CLAUDE.local.md', '/workspace/app/web/AGENTS.md', '/workspace/app/web/CLAUDE.local.md'],
  });
  assert.deepEqual(instructionFilePaths(path('/workspace'), { kind: 'WalkUp', names: ['AGENTS.md'], root: path('/workspace') }), { ok: true, value: ['/workspace/AGENTS.md'] });
  assert.deepEqual(instructionFilePaths(path('/workspace/app'), { kind: 'None' }), { ok: true, value: [] });
  const below = instructionFilePaths(path('/workspace'), { kind: 'WalkUp', names: ['AGENTS.md'], root: path('/workspace/app') });
  assert.deepEqual(below, { ok: false, error: 'the walk\'s root /workspace/app is not the working directory /workspace or a directory above it' });
  assert.equal(instructionLabel(path('/workspace/app/AGENTS.md')), 'Project instructions from /workspace/app/AGENTS.md, for work under /workspace/app; where files disagree, the one in the deeper directory applies');
});

test('30.2: each skill loaded narrows the tools in use to the intersection, and none widens it', () => {
  const only = (...names: string[]): SkillTools => ({ kind: 'Only', tools: names.map(tool) });
  const one = narrowScope(UNSCOPED, 'review', only('read_file', 'edit_file'));
  assert.deepEqual(one, { kind: 'Scoped', skills: ['review'], tools: ['read_file', 'edit_file'] });
  assert.deepEqual(narrowScope(one, 'plain', { kind: 'AllOfRole' }), one, 'a skill without allowed-tools leaves the scope as it is');
  const two = narrowScope(one, 'wide', only('read_file', 'write_file'));
  assert.deepEqual(two, { kind: 'Scoped', skills: ['review', 'wide'], tools: ['read_file'] });
  assert.equal(scopeAllows(two, 'read_file'), true);
  assert.equal(scopeAllows(two, 'write_file'), false, 'the second skill named it, the first did not');
  assert.equal(scopeAllows(two, 'skill_load'), true, 'loading a skill can only narrow further');
  assert.equal(scopeAllows(UNSCOPED, 'anything'), true);
  assert.equal(describeDenial({ kind: 'ToolNotAllowedBySkill', tool: 'write_file', skills: ['review', 'wide'] }), 'denied: tool "write_file" is not in the allowed-tools of skills "review", "wide", in use until this turn ends');
});

const skillLoad = (directory: string): ToolInvocation => ({ kind: 'Opaque', tool: tool('skill_load'), args: textPayload(JSON.stringify({ path: directory })) });

function denials(events: readonly AgentEvent[]): unknown[] {
  return events.flatMap((event) => (event.kind === 'policy_denied' ? [event.denial] : []));
}

function issued(effects: readonly Effect[], kind: Effect['body']['kind']): number {
  return effects.filter((effect) => effect.body.kind === kind).length;
}

test('30.2: a skill\'s allowed-tools denies other tools of the role until the turn ends, and never grants one the role lacks', () => {
  const role = leadRole({ tools: [...leadRole().tools, tool('skill_load')] });
  const driver = new Driver(parameters({ role, catalogue: [role], tools: [...TOOLS, descriptor('skill_load', 'ReadOnly')] }));
  driver.user('review this');
  driver.reply([use('s', skillLoad('/workspace/skills/review'))]);
  const loaded = driver.send({
    kind: 'ToolResult',
    at: driver.at(),
    effect: driver.last('RunTool').id,
    outcome: { kind: 'SkillLoaded', content: textPayload('Read the diff first.'), skill: 'review', tools: { kind: 'Only', tools: [tool('read_file'), tool('forbidden')] } },
    egress: [],
  });
  assert.deepEqual(
    loaded.events.filter((event) => event.kind === 'skill_loaded').map((event) => event.kind === 'skill_loaded' && [event.skill, event.tools]),
    [['review', { kind: 'Only', tools: ['read_file', 'forbidden'] }]],
  );
  assert.deepEqual(driver.state.skills, { kind: 'Scoped', skills: ['review'], tools: ['read_file', 'forbidden'] });

  const from = driver.log.length;
  const calls = driver.reply([use('a', read('/workspace/a')), use('b', write('/workspace/b', 'x')), use('c', lookup('q')), use('d', { kind: 'Opaque', tool: tool('forbidden'), args: textPayload('{}') })]);
  assert.equal(issued(calls.effects, 'WorkspaceOp'), 1, 'the read the skill allows runs');
  // The write waits for the read before it is checked, as any write does.
  const rest = driver.fs(driver.last('WorkspaceOp').id, statted('/workspace/a'));
  assert.deepEqual(denials(driver.log.slice(from)), [
    { kind: 'ToolNotAllowedBySkill', tool: 'write_file', skills: ['review'] },
    { kind: 'ToolNotAllowedBySkill', tool: 'lookup', skills: ['review'] },
    // Named by the skill, but the role does not hold it: the role's own denial, first.
    { kind: 'ToolNotAllowed', tool: 'forbidden', role: 'lead' },
  ]);
  assert.equal(issued(rest.effects, 'WorkspaceOp') + issued(rest.effects, 'RunTool'), 0, 'nothing denied runs');
  driver.reply([{ kind: 'Text', text: 'done' }]);
  assert.deepEqual(driver.state.skills, { kind: 'Unscoped' }, 'the turn ended');

  // The next turn has the role's whole policy again.
  driver.user('now write it');
  const next = driver.reply([use('e', write('/workspace/b', 'x'))]);
  assert.deepEqual(denials(next.events), []);
  assert.equal(issued(next.effects, 'WorkspaceOp'), 1);
});

test('30.2: a user command is /name and its arguments; a path that starts with / is not one', () => {
  assert.deepEqual(parseUserCommand('/review src/a.ts "two words"'), { ok: true, value: { name: 'review', args: 'src/a.ts "two words"' } });
  assert.deepEqual(parseUserCommand('  /fix-bug  '), { ok: true, value: { name: 'fix-bug', args: '' } });
  assert.deepEqual(parseUserCommand('/workspace/a.ts fails'), { ok: false, error: 'NotACommand' });
  assert.deepEqual(parseUserCommand('please /review'), { ok: false, error: 'NotACommand' });
  assert.deepEqual(parseUserCommand('/Review'), { ok: false, error: 'NotACommand' });
  assert.deepEqual(splitArguments(' a  "b c" "say \\"hi\\""'), { ok: true, value: ['a', 'b c', 'say "hi"'] });
  assert.deepEqual(splitArguments('"open'), { ok: false, error: 'the quote opened at character 1 is not closed' });
});

test('30.2: a template takes its arguments as $ARGUMENTS and $1 to $9, and refuses too few or ones it would drop', () => {
  assert.deepEqual(expandTemplate('review', 'Review $1 against $2. Cost: $$5.', 'a.ts "the spec"'), { ok: true, value: 'Review a.ts against the spec. Cost: $5.' });
  assert.deepEqual(expandTemplate('ask', 'Question: $ARGUMENTS', 'why is "this" slow?'), { ok: true, value: 'Question: why is "this" slow?' });
  assert.deepEqual(expandTemplate('ask', 'First $1, all: $ARGUMENTS', 'x y'), { ok: true, value: 'First x, all: x y' });
  assert.deepEqual(expandTemplate('review', 'Review $1 against $2.', 'a.ts'), { ok: false, error: '/review takes 2 arguments and was given 1' });
  assert.deepEqual(expandTemplate('status', 'Report the status.', 'extra'), { ok: false, error: '/status takes no arguments and was given 1' });
  assert.deepEqual(expandTemplate('one', 'Look at $1.', 'a b'), { ok: false, error: '/one takes at most 1 argument and was given 2' });
});

test('30.2: a line starting // is text with one / removed, so a message may begin with a slash', () => {
  assert.deepEqual(userLine('//tmp is full'), { kind: 'Text', text: '/tmp is full' });
  assert.deepEqual(userLine('  //review now'), { kind: 'Text', text: '  /review now' });
  assert.deepEqual(userLine('/review src/a.ts'), { kind: 'Command', command: { name: 'review', args: 'src/a.ts' } });
  assert.deepEqual(userLine('/workspace/a.ts fails'), { kind: 'Text', text: '/workspace/a.ts fails' });
  assert.deepEqual(userLine('hello'), { kind: 'Text', text: 'hello' });
});
