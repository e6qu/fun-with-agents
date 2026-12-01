// The wasmtime host (design P5, 7.3): the agent and the workspace realm as two
// WebAssembly components under wasmtime, with the host's SQLite behind the
// `sql` import. The agent runs a scripted model (O6); everything else is the
// shipped code: the session, the tools, the egress proxy, the realm and the
// workspace filesystem.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { DEFAULT_EXAMPLE, exampleConfig } from '@fwa/evals';
import { HOST, host, hostFails, script, session, tempDirectory, testBuild, toolResults, writeConfig } from './support.ts';

const config = exampleConfig(DEFAULT_EXAMPLE);

test('P5: the agent edits a file in its workspace, both running as components under wasmtime', { timeout: 900_000 }, async () => {
  const directory = tempDirectory('edit');
  const configPath = writeConfig(directory, config);
  const first = await session(directory, configPath, [
    script(
      [{ say: 'Creating the file.' }, { call: 'c1', tool: 'write_file', args: { path: 'notes.txt', content: 'hello' } }],
      [{ call: 'c2', tool: 'edit_file', args: { path: 'notes.txt', old_text: 'hello', new_text: 'hello world' } }, { call: 'c3', tool: 'read_file', args: { path: '/workspace/notes.txt' } }],
      [{ say: 'Done.' }],
    ),
  ]);
  assert.deepEqual(first.stops, ['Completed']);
  // The first result is the memory index, read before the first turn; there is none yet.
  assert.deepEqual(toolResults(first.events).slice(1), ['Succeeded: added /workspace/notes.txt', 'Succeeded: modified /workspace/notes.txt (1 replacement)', 'Succeeded: hello world']);

  // Another process opens the same databases: the session goes on from its log, and the file is still there (K2).
  const second = await session(directory, configPath, [script([{ call: 'c4', tool: 'read_file', args: { path: '/workspace/notes.txt' } }], [{ say: 'It says hello world.' }])]);
  assert.deepEqual(second.stops, ['Completed']);
  assert.deepEqual(toolResults(second.events).slice(-1), ['Succeeded: hello world']);
  assert.equal(second.events.filter((event) => event.kind === 'user_message').length, 2, 'the log holds both turns');
  process.stderr.write(`wasmtime timings, first open: ${JSON.stringify(first.timings)}\nreopened: ${JSON.stringify(second.timings)}\n`);
});

test('P5: the realm component imports its database and WASI, and no network; only the agent imports wasi:http', async () => {
  const build = await testBuild();
  const imports = (component: string): string[] => host(['imports', '--component', component]).map((line) => String(line));
  const realm = imports(build.realm.path);
  const agent = imports(build.agent.path);
  const ours = (names: readonly string[]): string[] => names.filter((name) => name.startsWith('fwa:')).map((name) => name.replace(/@.*$/, ''));
  assert.deepEqual(ours(realm), ['fwa:host/channel', 'fwa:host/sql']);
  assert.deepEqual(ours(agent), ['fwa:host/channel', 'fwa:host/realm', 'fwa:host/secrets', 'fwa:host/sql']);
  assert.ok(!realm.some((name) => name.startsWith('wasi:http') || name.startsWith('wasi:sockets')), realm.join(', '));
  assert.ok(agent.some((name) => name.startsWith('wasi:http/outgoing-handler')));
  assert.ok(!agent.some((name) => name.startsWith('wasi:sockets')));
});

// What a component's connection lets it reach besides the database it opened: the host's own class, given the
// statements a component could send through `exec`. Run in Python, without a component, since the boundary is there.
const ATTACHING = String.raw`
import importlib.util, json, os, sqlite3, sys
spec = importlib.util.spec_from_file_location('host', sys.argv[1])
host = importlib.util.module_from_spec(spec)
spec.loader.exec_module(host)
directory = sys.argv[2]
agent = sqlite3.connect(os.path.join(directory, 'session.sqlite'))
agent.execute('CREATE TABLE events (body TEXT)')
agent.execute("INSERT INTO events VALUES ('the agent wrote this')")
agent.commit()
agent.close()
realm = host.Databases(os.path.join(directory, 'workspace'), lambda name: name in host.REALM_DATABASES)
os.makedirs(os.path.join(directory, 'workspace'))
connection = realm.connection(realm.open('workspace.sqlite'))
out = {'open': realm.open('../session.sqlite')}
for name, statement in [
    ('attach', "ATTACH DATABASE '" + os.path.join(directory, 'session.sqlite') + "' AS agent"),
    ('vacuum', "VACUUM INTO '" + os.path.join(directory, 'copied.sqlite') + "'"),
]:
    try:
        connection.executescript(statement)
        out[name] = 'ran'
    except sqlite3.Error as error:
        out[name] = 'refused: ' + str(error)
try:
    out['read'] = connection.execute('SELECT body FROM agent.events').fetchall()
except sqlite3.Error as error:
    out['read'] = 'refused: ' + str(error)
out['files'] = sorted(os.listdir(directory))
print(json.dumps(out))
`;

test('P5, section 11 on wasmtime: a component opens only its own databases, and no statement it runs can attach another file (second review, W9)', () => {
  const directory = tempDirectory('attach');
  const ran = spawnSync('python3', ['-I', '-B', '-c', ATTACHING, HOST, directory], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(ran.status, 0, ran.stderr);
  const out = JSON.parse(ran.stdout) as { readonly [name: string]: unknown };
  assert.equal(out['open'], 'this component may not open a database called "../session.sqlite"');
  assert.match(String(out['attach']), /^refused: /);
  assert.match(String(out['vacuum']), /^refused: /);
  assert.match(String(out['read']), /^refused: /);
  assert.deepEqual(out['files'], ['session.sqlite', 'workspace'], 'nothing was written outside the realm directory');
});

test('P5: programs have no executor in the component and say so; the shell built-ins work; the egress proxy decides inside the agent', { timeout: 900_000 }, async () => {
  const directory = tempDirectory('exec');
  const withWeb = JSON.parse(config);
  withWeb.egress.rules.push({ id: 'web', roles: ['lead'], host: 'example.com', methods: ['GET'], pathPrefix: '/' });
  const run = await session(directory, writeConfig(directory, JSON.stringify(withWeb)), [
    script(
      [
        { call: 'c1', tool: 'run_code', args: { code: 'return 1 + 1;' } },
        { call: 'c2', tool: 'run_python', args: { code: 'print(1)' } },
        { call: 'c3', tool: 'shell', args: { command: 'echo made > made.txt && cat made.txt' } },
        { call: 'c4', tool: 'run_command', args: { command: 'awk', args: ['BEGIN { print 1 }'] } },
        { call: 'c5', tool: 'web_fetch', args: { url: 'https://example.com/' } },
      ],
      [{ say: 'Noted.' }],
    ),
  ]);
  assert.deepEqual(run.stops, ['Completed']);
  const results = toolResults(run.events).slice(1);
  assert.equal(results.length, 4, results.join('\n'));
  assert.match(results[0] ?? '', /this host has no JavaScript executor/);
  assert.match(results[1] ?? '', /this host has no Python executor/);
  assert.match(results[2] ?? '', /made/);
  // The host's profile has no WASI tools, so `run_command` is not one of its tools at all (P7), as on Cloudflare.
  assert.match(results[3] ?? '', /there is no tool named "run_command"/);
  // The proxy in the agent component asks the host for the secrets it scans responses for. None was passed
  // to this run (no --secret), so it refuses the request before anything reaches wasi:http, and says so (E6, E8).
  const denied = run.events.filter((event) => event.kind === 'policy_denied').map((event) => JSON.stringify(event['denial']));
  assert.deepEqual(denied, ['{"kind":"Egress","denial":{"kind":"SecretUnavailable","secret":"model-key"}}']);
  const records = run.events.filter((event) => event.kind === 'egress_request').map((event) => JSON.stringify(event['record']));
  assert.equal(records.length, 1);
  assert.match(records[0] ?? '', /"rule":\{"kind":"Matched","id":"web"\}/);
  assert.match(records[0] ?? '', /"disposition":\{"kind":"Denied","denial":\{"kind":"SecretUnavailable","secret":"model-key"\}\}/);
});

test('P5: a configuration with a program hook does not open where the agent has no QuickJS', { timeout: 900_000 }, async () => {
  const build = await testBuild();
  const directory = tempDirectory('hooks');
  const hooked = exampleConfig({ ...DEFAULT_EXAMPLE, hooks: [{ name: 'deny-all', points: ['BeforeToolCall'], source: "return { kind: 'Deny', reason: 'no' };" }] });
  const failed = hostFails(['session', '--build', build.directory, '--dir', directory, '--config', writeConfig(directory, hooked), '--session', 'test']);
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /this host cannot run program hooks .* deny-all/);
});

test('V4 on wasmtime: the workspace conformance suite passes on the BlockStore the realm component uses, over the host\'s SQLite', { timeout: 900_000 }, async () => {
  const build = await testBuild();
  const lines = host(['conformance', '--component', build.conformance.path, '--dir', tempDirectory('conformance')]);
  const cases = lines.filter((line): line is { name: string; passed: boolean; error?: string } => typeof line === 'object' && line !== null && 'passed' in line);
  assert.ok(cases.length >= 38, `only ${cases.length} cases ran`);
  const failed = cases.filter((entry) => !entry.passed);
  assert.deepEqual(failed, [], failed.map((entry) => `${entry.name}: ${entry.error ?? ''}`).join('\n'));
  process.stderr.write(`wasmtime conformance: ${cases.length} of ${cases.length} cases passed\n`);
});
