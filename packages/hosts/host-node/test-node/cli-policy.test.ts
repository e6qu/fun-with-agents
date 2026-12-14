// What replaces approval, made visible (30.7, Y2): `fwa policy` prints the
// grants of every role, `chat` and `serve` print what the root role may do
// before they start, and every denial the command line shows names the rule or
// the grant that was missing. Run by Node only: it starts the Node entry point,
// with the model scripted at the far end of the network (`fake-anthropic.ts`).

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { parseConfig, policyReport, policySummary } from '@fwa/runtime';
import { nodeToolRegistry } from '../src/index.ts';
import { tempDirectory } from '../test/support.ts';

const root = resolve(import.meta.dirname, '../../../..');
const CLI = resolve(root, 'packages/hosts/host-node/src/cli/cli.ts');
const FAKE = resolve(import.meta.dirname, 'fake-anthropic.ts');
const CONFIG = resolve(root, 'examples/config.claude.json');
// Made up. The egress proxy sends it to the fake model, which does not look at it.
const KEY = 'sk-ant-test-0000';

interface Ran {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function fwa(line: readonly string[], options: { readonly script?: readonly unknown[]; readonly input?: string } = {}): Ran {
  const directory = tempDirectory('cli-policy-script');
  const script = join(directory, 'script.json');
  writeFileSync(script, JSON.stringify(options.script ?? []));
  const env = { PATH: process.env['PATH'] ?? '', ANTHROPIC_API_KEY: KEY, FWA_FAKE_MODEL: 'script', FWA_FAKE_SCRIPT: script };
  const ran = spawnSync(process.execPath, ['--import', FAKE, CLI, ...line], { cwd: root, env, encoding: 'utf8', timeout: 60_000, input: options.input ?? '' });
  return { status: ran.status, stdout: ran.stdout, stderr: ran.stderr };
}

function parsed(file: string): ReturnType<typeof parseConfig> {
  return parseConfig(readFileSync(file, 'utf8'), nodeToolRegistry().descriptors);
}

test('Y1, Y2: the agent can prepare a policy for a later run and keep working unattended after a denial', () => {
  const parent = tempDirectory('cli-unattended');
  const project = join(parent, 'policy');
  mkdirSync(project);
  const next = join(project, 'config.json');
  const original = readFileSync(CONFIG, 'utf8');
  writeFileSync(next, original);
  const session = ['--config', CONFIG, '--dir', join(parent, 'editing')];
  const imported = fwa(['import', project, ...session]);
  assert.equal(imported.status, 0, imported.stderr);

  const before = '"protectedPaths": [';
  const after = before + '{"pattern":"notes.txt","effect":"ReadOnly","roles":{"kind":"All"}},';
  const edited = fwa(['run', ...session, 'Make notes.txt read-only for future runs in config.json, then write notes.txt.'], {
    script: [
      { tool: 'read_file', input: { path: 'config.json' } },
      { tool: 'edit_file', input: { path: 'config.json', old_text: before, new_text: after } },
      { tool: 'write_file', input: { path: 'notes.txt', content: 'original grants' } },
      { text: 'Done.' },
    ],
  });
  assert.equal(edited.status, 0, edited.stderr);
  assert.equal(readFileSync(next, 'utf8'), original);
  const exported = fwa(['export', '--to', project, ...session]);
  assert.equal(exported.status, 0, exported.stderr);
  assert.equal(readFileSync(next, 'utf8'), original.replace(before, after));
  assert.equal(readFileSync(join(project, 'notes.txt'), 'utf8'), 'original grants');

  const report = fwa(['policy', '--config', next]);
  assert.equal(report.status, 0, report.stderr);
  assert.match(report.stdout, /"notes\.txt": read-only for every role/);
  const fresh = ['--config', next, '--dir', join(parent, 'fresh')];
  const reimported = fwa(['import', project, ...fresh]);
  assert.equal(reimported.status, 0, reimported.stderr);
  // The helper closes stdin. Neither the refusal nor the allowed alternative needs an answer.
  const ran = fwa(['run', ...fresh, 'Write notes.txt or, if protected, draft.txt.'], {
    script: [
      { tool: 'write_file', input: { path: 'notes.txt', content: 'forbidden' } },
      { tool: 'write_file', input: { path: 'draft.txt', content: 'allowed' } },
      { text: 'Done.' },
    ],
  });
  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stderr, /denied: \/workspace\/notes\.txt is read-only/);
  assert.doesNotMatch(ran.stderr + ran.stdout, /approval|confirm|\[y\/n\]/i);
  const result = fwa(['export', '--to', project, ...fresh]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(join(project, 'notes.txt'), 'utf8'), 'original grants');
  assert.equal(readFileSync(join(project, 'draft.txt'), 'utf8'), 'allowed');
});

test('Y2, 30.7: `fwa policy` prints every role, every egress rule and every secret by id, and never the variable that holds a secret', () => {
  const ran = fwa(['policy', '--config', CONFIG]);
  assert.equal(ran.status, 0, ran.stderr);
  const config = parsed(CONFIG);
  assert.ok(config.ok);
  assert.equal(ran.stdout, `${policyReport(config.value).join('\n')}\n`, 'the command prints the pure report of the parsed file');
  for (const role of config.value.roles) assert.match(ran.stdout, new RegExp(`^Role "${role.name}" \\(`, 'm'));
  for (const rule of config.value.egress.rules) assert.ok(ran.stdout.includes(`(rule "${rule.id}")`), rule.id);
  // 24.3: each binding is shown with the requests it covers: every request to its hosts, or the methods and paths it names.
  for (const binding of config.value.egress.bindings) {
    const requests = binding.requests.kind === 'Every' ? `requests to ${binding.hosts.join(', ')}` : `${binding.requests.methods.join(', ')} requests to ${binding.hosts.join(', ')} at `;
    assert.ok(ran.stdout.includes(`secret "${binding.secret}" is attached by the egress proxy to ${requests}`), binding.secret);
  }
  for (const source of config.value.secrets.names) assert.ok(!ran.stdout.includes(source.variable), `the variable ${source.variable} is not shown`);
  // What a child is given is its role narrowed to its parent's: the reviewer starts with read-only tools.
  assert.match(ran.stdout, /^ {4}"reviewer": tools read_file, list_dir, glob, grep, stat, /m);
  assert.match(ran.stdout, /^ {2}starts no other agent: it holds none of spawn, spawn_workflow and plan$/m);
  // 30.1: the project's protected paths, each with what it means; nothing else is protected.
  assert.match(ran.stdout, /^ {2}protected paths of the project \(project\.protectedPaths, relative to \/workspace, matched in any letter case; nothing else is protected\):$/m);
  assert.match(ran.stdout, /^ {4}"CODEOWNERS": read-only for every role: no tool or program they run may write, rename, remove or chmod it$/m);
  assert.match(ran.stdout, /^ {4}"\*\*\/\.env": hidden: `fwa import` leaves it out and `fwa export` never touches it$/m);
  assert.doesNotMatch(ran.stdout, /workflows/, 'pipelines are not protected unless the project lists them');
});

test('Y2: the report is a function of the configuration alone, for every example, and names every role a rule or a secret is for', () => {
  for (const name of ['config.claude.json', 'config.openai.json', 'config.self-improvement.json', 'config.decisions.json', 'config.haiku.json']) {
    const config = parsed(join(root, 'examples', name));
    assert.ok(config.ok, name);
    assert.deepEqual(policyReport(config.value), policyReport(config.value));
    const text = policyReport(config.value).join('\n');
    for (const role of [...config.value.egress.rules.flatMap((rule) => rule.roles), ...config.value.egress.bindings.flatMap((binding) => binding.roles)]) {
      assert.ok(text.includes(`Role "${role}"`) || text.includes(`Egress identity "${role}"`), `${name}: ${role}`);
    }
    assert.equal(policySummary(config.value).length, 4);
  }
  const improving = parsed(join(root, 'examples/config.self-improvement.json'));
  assert.ok(improving.ok);
  if (improving.value.selfImprovement.mode !== 'propose') throw new Error('the self-improvement example proposes');
  // The repository's role carries the repository's credential; the report says where that credential goes.
  const report = policyReport(improving.value).join('\n');
  const repository = improving.value.selfImprovement.repository;
  assert.ok(report.includes(`its own repository, checked out under ${repository.checkout} (18.4): it may change only what the agent-writable list covers`), 'the propose mode rule is shown');
  const unlisted = parsed(join(root, 'examples/config.claude.json'));
  assert.ok(unlisted.ok);
  const none = policyReport({ ...unlisted.value, project: { ...unlisted.value.project, protectedPaths: [] } }).join('\n');
  assert.ok(none.includes('  protected paths of the project: none; nothing under /workspace is protected but what project.protectedPaths lists'), none);
  assert.match(report, new RegExp(`^(Role|Egress identity) "${repository.role}"`, 'm'));
  for (const binding of improving.value.egress.bindings.filter((entry) => entry.roles.includes(repository.role))) assert.ok(report.includes(`secret "${binding.secret}" is attached by the egress proxy to requests to ${repository.host}`), binding.secret);
});

test('Y2: `fwa policy` needs --config and takes no arguments; asked for help it prints its usage', () => {
  const missing = fwa(['policy']);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /^fwa policy: it needs --config <file>/);
  const extra = fwa(['policy', '--config', CONFIG, 'lead']);
  assert.equal(extra.status, 2);
  const help = fwa(['policy', '--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /^what a configuration allows:/);
  assert.match(fwa(['help']).stdout, /fwa policy --config <file>/);
});

test('Y2, 30.7: `chat` prints what the root role may do before it starts, and a path denial names the rule that is missing', () => {
  const directory = join(tempDirectory('cli-policy-chat'), 'session');
  const ran = fwa(['chat', '--config', CONFIG, '--dir', directory], {
    script: [{ tool: 'read_file', input: { path: '/private/notes.txt' } }, { text: 'I may not read it.' }],
    input: 'Read /private/notes.txt.\n',
  });
  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stderr, /^# runs without asking \(D50\) as role "lead": \d+ tools; paths \/workspace read and write;/m);
  assert.match(ran.stderr, /^# requests may go to: api\.anthropic\.com, cdn\.jsdelivr\.net, registry\.npmjs\.org, pypi\.org, files\.pythonhosted\.org; secrets: model-key to api\.anthropic\.com$/m);
  assert.ok(ran.stderr.includes('  denied: no policy rule allows role "lead" to read /private/notes.txt'), ran.stderr);
});

test('Y2, E11: an egress denial in `run` names the role, the method and the destination no rule allows', () => {
  const directory = join(tempDirectory('cli-policy-egress'), 'session');
  const ran = fwa(['run', '--config', CONFIG, '--dir', directory, 'Fetch the page.'], {
    script: [{ tool: 'web_fetch', input: { url: 'https://example.org/page' } }, { text: 'It was refused.' }],
  });
  assert.equal(ran.status, 0, ran.stderr);
  assert.ok(ran.stderr.includes('denied by the egress proxy: no egress rule allows role "lead" to GET https://example.org/page'), ran.stderr);
});
