// The command line on Deno (P3): started with the narrowest permissions the
// agent's own process runs with. Run by Deno only.
//
// No test reaches the network, so `run` and `chat` are started here with every
// permission the launcher would give except the hosts to connect to. The model
// call is then refused by the runtime itself, which is also what must happen to
// any connection the configuration does not name.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { none } from '@fwa/core';
import { parseConfig } from '@fwa/runtime';
import { DENO_IMPORT_HOSTS, denoAgentAccess, denoAgentPermissions, denoHost, nodeToolRegistry } from '../src/index.ts';
import { repoRoot, tempDirectory } from '../test/support.ts';

const host = denoHost();
const cli = fileURLToPath(new URL('../src/cli/cli-deno.ts', import.meta.url));
const launcher = fileURLToPath(new URL('../src/cli/deno-launch.ts', import.meta.url));
const configFile = join(repoRoot, 'examples/config.claude.json');
// Not a key: nothing is ever sent. The variable must exist for the egress proxy to read.
const environment = { ANTHROPIC_API_KEY: 'sk-test-not-a-key', NO_COLOR: '1' };

function access(sessionDirectory: string): ReturnType<typeof denoAgentAccess> {
  const config = parseConfig(readFileSync(configFile, 'utf8'), nodeToolRegistry().descriptors);
  assert.ok(config.ok);
  return denoAgentAccess(config.value, configFile, [], sessionDirectory, none, none);
}

/** Starts the command line as the launcher does, but with no host to connect to. */
function offline(sessionDirectory: string, args: readonly string[], input: string): { readonly status: number | null; readonly stdout: string; readonly stderr: string } {
  const permissions = denoAgentPermissions({ ...access(sessionDirectory), egressHosts: [] });
  return spawnSync(host.binary, ['run', ...permissions, cli, ...args, '--config', configFile, '--dir', sessionDirectory], { env: environment, input, encoding: 'utf8', timeout: 60_000 });
}

test('the agent on Deno is given only its files, its secrets\' variables, its egress hosts and the two programs it starts', () => {
  const directory = join(tempDirectory('flags'), 'session');
  assert.deepEqual(denoAgentPermissions(access(directory)), [
    '--no-prompt',
    '--no-remote',
    '--node-modules-dir=manual',
    `--deny-import=${DENO_IMPORT_HOSTS.join(',')}`,
    // The session's signal files (31) are under it, in the configured `signals` directory.
    `--allow-read=${repoRoot},${configFile},${directory},${join(directory, 'signals')}`,
    `--allow-write=${directory},${join(directory, 'signals')}`,
    `--allow-run=${host.binary},git`,
    '--allow-env=ANTHROPIC_API_KEY,NODE_V8_COVERAGE',
    '--allow-net=api.anthropic.com:443,cdn.jsdelivr.net:443,registry.npmjs.org:443,pypi.org:443,files.pythonhosted.org:443',
  ]);
  // The images a command line names are read; a configured turn-end notifier is started (PJ3, 30.3).
  const config = parseConfig(readFileSync(configFile, 'utf8'), nodeToolRegistry().descriptors);
  assert.ok(config.ok);
  const notifying = { ...config.value, turnEndNotice: { kind: 'Command' as const, argv: ['notify-send', '--app-name=fwa'] as const } };
  const flags = denoAgentPermissions(denoAgentAccess(notifying, configFile, ['shot.png'], directory, none, none));
  assert.ok(flags.includes(`--allow-read=${repoRoot},${configFile},${resolve('shot.png')},${directory},${join(directory, 'signals')}`), flags.join(' '));
  assert.ok(flags.includes(`--allow-run=${host.binary},git,notify-send`), flags.join(' '));
});

test('30.4, 30.5: `run`\'s goal and schema files are read as well, and nothing else is added', () => {
  const directory = join(tempDirectory('flags-files'), 'session');
  const config = parseConfig(readFileSync(configFile, 'utf8'), nodeToolRegistry().descriptors);
  assert.ok(config.ok);
  const files = ['goal.json', 'schema.json'];
  const granted = denoAgentPermissions(denoAgentAccess(config.value, configFile, files, directory, none, none));
  const plain = denoAgentPermissions(access(directory));
  assert.deepEqual(
    granted.filter((flag) => !flag.startsWith('--allow-read=')),
    plain.filter((flag) => !flag.startsWith('--allow-read=')),
  );
  assert.ok(granted.includes(`--allow-read=${repoRoot},${configFile},${files.map((file) => resolve(file)).join(',')},${directory},${join(directory, 'signals')}`), granted.join(' '));
});

test('run, chat and log work on Deno with the agent\'s permissions, and a host that was not granted cannot be reached', () => {
  const directory = join(tempDirectory('cli'), 'session');
  const ran = offline(directory, ['run', 'Say hello.'], '');
  // The session opened, the realm started and the turn got as far as the model call: the only thing missing is the network.
  // The failure says why: the proxy's reason, not only the SDK's "Connection error.".
  assert.match(ran.stderr, /! error: ModelFailed \(0 egress failed: Requires net access to "api\.anthropic\.com:443".*\)\n! stopped: Failed \(the model call failed: ProviderError\)/);
  assert.equal(ran.status, 3, `30.5: a run that stopped Failed exits 3: ${ran.stderr}`);
  assert.ok(existsSync(join(directory, 'workspace', 'workspace.sqlite')), 'the realm created the workspace database');

  const logged = offline(directory, ['log'], '');
  assert.equal(logged.status, 0, logged.stderr);
  const kinds = logged.stdout.split('\n').filter((line) => line !== '').map((line) => line.split('\t')[1]);
  assert.equal(kinds[0], 'user_message');
  assert.ok(kinds.includes('model_call'));
  assert.equal(kinds.at(-1), 'stopped');

  // Both lines arrive before the first turn is over; each still gets its turn, and the end of input ends the chat.
  const chatted = offline(join(tempDirectory('chat'), 'session'), ['chat'], 'Say hello.\nAnd again.\n');
  assert.equal(chatted.stderr.split('! stopped: Failed (the model call failed: ProviderError)').length - 1, 2, chatted.stderr);
  assert.equal(chatted.status, 0, chatted.stderr);
});

test('the launcher works out the permissions from the configuration and starts the command line with them', () => {
  const directory = join(tempDirectory('launch'), 'session');
  // The launcher itself needs only to read the configuration and to start the runtime.
  const own = ['run', '--no-prompt', `--allow-read=${configFile}`, `--allow-run=${host.binary}`, launcher];
  // `record` opens the session; `log` reads only its store, and refuses a directory that holds none.
  const missing = spawnSync(host.binary, [...own, 'log', '--config', configFile, '--dir', directory], { env: environment, encoding: 'utf8', timeout: 60_000 });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /^no session in /);
  const record = JSON.stringify({ kind: 'Improvement', summary: 's', rationale: 'r', component: 'cli', evidence: '' });
  const recorded = spawnSync(host.binary, [...own, 'record', '--config', configFile, '--dir', directory, record], { env: environment, encoding: 'utf8', timeout: 60_000 });
  assert.equal(recorded.status, 0, recorded.stderr);
  assert.ok(existsSync(join(directory, 'session.sqlite')), 'the session was opened where the command line said');
  const logged = spawnSync(host.binary, [...own, 'log', '--config', configFile, '--dir', directory], { env: environment, encoding: 'utf8', timeout: 60_000 });
  assert.equal(logged.status, 0, logged.stderr);
  assert.equal(logged.stdout, '');

  // A command line the command line does not take is refused by it, with the reason and the whole usage, as on Node.
  const unusable = spawnSync(host.binary, [...own, 'log', '--dir', directory], { env: environment, encoding: 'utf8', timeout: 60_000 });
  assert.equal(unusable.status, 2);
  assert.match(unusable.stderr, /^fwa: `log` needs --config <file>\n\nusage:/);
  for (const part of ['fwa serve', 'named sandboxes']) assert.ok(unusable.stderr.includes(part), part);
  const help = spawnSync(host.binary, [...own, '--help'], { env: environment, encoding: 'utf8', timeout: 60_000 });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /^usage:/);
  for (const part of ['fwa serve', 'named sandboxes']) assert.ok(help.stdout.includes(part), part);
});

test('30.6, F2, F3: the commands that are Node only say so on Deno, and --session works through the launcher', () => {
  const sessions = tempDirectory('deno-named');
  const own = ['run', '--no-prompt', `--allow-read=${configFile}`, `--allow-run=${host.binary}`, launcher];
  for (const command of [['rpc', '--dialect', 'fwa'], ['acp'], ['sessions', 'list']]) {
    const refused = spawnSync(host.binary, [...own, ...command, '--config', configFile, '--dir', sessions], { env: environment, encoding: 'utf8', timeout: 60_000 });
    assert.equal(refused.status, 2, refused.stderr);
    assert.match(refused.stderr, new RegExp(`^fwa: \`${command[0] ?? ''}\` runs on the Node host only: `));
  }
  const record = JSON.stringify({ kind: 'Improvement', summary: 's', rationale: 'r', component: 'cli', evidence: '' });
  const recorded = spawnSync(host.binary, [...own, 'record', '--config', configFile, '--dir', sessions, '--session', 'named', record], { env: environment, encoding: 'utf8', timeout: 60_000 });
  assert.equal(recorded.status, 0, recorded.stderr);
  assert.ok(existsSync(join(sessions, 'named', 'session.sqlite')), 'the session is the directory of its name');
});

test('the Deno launcher passes the configured hooks file to policy and session commands only when granted', () => {
  const parent = tempDirectory('launch-hooks');
  const config = join(parent, 'config.json');
  const path = join(parent, 'hooks.json');
  writeFileSync(path, JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Write', hooks: [{ type: 'command', command: 'exit 2' }] }] } }));
  writeFileSync(config, JSON.stringify({ ...JSON.parse(readFileSync(configFile, 'utf8')), hooksFile: { kind: 'File', path } }));
  const run = (read: string, ...args: string[]) =>
    spawnSync(host.binary, ['run', '--no-prompt', `--allow-read=${read}`, `--allow-run=${host.binary}`, launcher, ...args, '--config', config], { env: environment, encoding: 'utf8', timeout: 60_000 });
  const denied = run(config, 'policy');
  assert.equal(denied.status, 1);
  assert.match(denied.stderr, /hooksFile .*cannot be read/);
  const granted = `${config},${path}`;
  const policy = run(granted, 'policy');
  assert.equal(policy.status, 0, policy.stderr);
  const record = JSON.stringify({ kind: 'Improvement', summary: 's', rationale: 'r', component: 'cli', evidence: '' });
  const recorded = run(granted, 'record', '--dir', join(parent, 'session'), record);
  assert.equal(recorded.status, 0, recorded.stderr);
});

test('the Deno launcher grants a named patch and transcript their own staging paths outside the session', () => {
  const source = tempDirectory('deno-export-source');
  const parent = tempDirectory('deno-export');
  const directory = join(parent, 'session');
  writeFileSync(join(source, 'a'), 'original');
  const own = ['run', '--no-prompt', `--allow-read=${configFile}`, `--allow-run=${host.binary}`, launcher];
  const run = (...args: string[]) => {
    const result = spawnSync(host.binary, [...own, ...args, '--config', configFile, '--dir', directory],
      { env: environment, encoding: 'utf8', timeout: 60_000 });
    assert.equal(result.status, 0, result.stderr);
  };
  run('import', source);
  const output = join(parent, 'output');
  writeFileSync(output, 'previous');
  run('export', '--patch', output);
  assert.equal(readFileSync(output, 'utf8'), '');
  run('export', '--pi-session', output);
  assert.match(readFileSync(output, 'utf8'), /"type":"session"/);
});
