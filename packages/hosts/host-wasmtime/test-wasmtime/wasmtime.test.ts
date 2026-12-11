// The wasmtime host (design P5, 7.3): the agent and the workspace realm as two
// WebAssembly components under wasmtime, with the host's SQLite behind the
// `sql` import. The agent runs a scripted model (O6); everything else is the
// shipped code: the session, the tools, the egress proxy, the realm and the
// workspace filesystem.

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { DEFAULT_EXAMPLE, exampleConfig } from '@fwa/evals';
import { egressConformanceCases, sqlStoreConformanceCases, storeConformanceCases } from '@fwa/runtime/conformance';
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

/** A command the shell cannot hear a kill in: a regular expression that backtracks for far longer than any test. */
const UNSTOPPABLE = "printf 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\\n' | grep -E '^(a+)+b$'";

/** Whether the session's log holds a committed call of `tool`, read as another process reads a store in use. */
function called(directory: string, tool: string): boolean {
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(join(directory, 'session.sqlite'), { readOnly: true });
  } catch {
    return false;
  }
  try {
    const rows = db.prepare("SELECT body FROM events WHERE actor = 'main' AND kind = 'tool_call'").all();
    return rows.some((row) => typeof row['body'] === 'string' && row['body'].includes(`"tool":"${tool}"`));
  } catch {
    // Not made yet.
    return false;
  } finally {
    db.close();
  }
}

test('P5, K1 on wasmtime: the host killed while a program runs; reopened, the session goes on from its log, the program is recorded as killed and started again (8.6)', { timeout: 900_000 }, async () => {
  const build = await testBuild();
  const directory = tempDirectory('kill');
  // A short program limit, so the program started again on recovery ends at it.
  const PROGRAM_LIMIT_MS = 10_000;
  const limited = JSON.parse(config);
  limited.processLimits.wallMs = PROGRAM_LIMIT_MS;
  const configPath = writeConfig(directory, JSON.stringify(limited));
  const first = script([{ call: 'c1', tool: 'write_file', args: { path: 'kept.txt', content: 'kept' } }], [{ call: 'c2', tool: 'shell', args: { command: UNSTOPPABLE } }], [{ say: 'Stopped searching.' }]);
  const running = spawn('python3', [HOST, 'session', '--build', build.directory, '--dir', directory, '--config', configPath, '--session', 'test', '--send', first], { stdio: ['ignore', 'ignore', 'pipe'] });
  let errors = '';
  running.stderr.setEncoding('utf8');
  running.stderr.on('data', (chunk: string) => (errors += chunk));
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => running.once('close', (code, signal) => resolve({ code, signal })));
  try {
    for (const started = Date.now(); !called(directory, 'shell'); ) {
      if (running.exitCode !== null) throw new Error(`the host ended before the shell was called:\n${errors}`);
      if (Date.now() - started > 600_000) throw new Error('the shell was not called within ten minutes');
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    // The command is running in the realm component, well inside its limit; the whole host goes, and records nothing more.
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    running.kill('SIGKILL');
    assert.deepEqual(await exited, { code: null, signal: 'SIGKILL' });
  } finally {
    running.kill('SIGKILL');
  }
  assert.equal(called(directory, 'shell'), true);

  const second = await session(directory, configPath, [script([{ call: 'c3', tool: 'read_file', args: { path: '/workspace/kept.txt' } }], [{ say: 'It is still there.' }])]);
  const seen = second.events.map((event) => (event.kind === 'tool_result' || event.kind === 'stopped' ? JSON.stringify(event).slice(0, 300) : event.kind)).join('\n');
  // The interrupted turn is resumed and completed, then the new one.
  assert.deepEqual(second.stops, ['Completed'], seen);
  assert.equal(second.events.filter((event) => event.kind === 'stopped').length, 2, seen);
  // The program that was running is recorded as killed and started again, from the one call that asked for it.
  assert.equal(second.events.filter((event) => event.kind === 'process_killed').length, 1, seen);
  assert.equal(second.events.filter((event) => event.kind === 'tool_call' && JSON.stringify(event).includes('"tool":"shell"')).length, 1, seen);
  assert.equal(second.events.filter((event) => event.kind === 'tool_result' && JSON.stringify(event).includes('"call":"c2"')).length, 1, seen);
  // What was committed before the kill is there.
  assert.equal(toolResults(second.events).at(-1), 'Succeeded: kept', seen);
  assert.equal(second.events.filter((event) => event.kind === 'user_message').length, 2, 'the log holds both turns');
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
    ('temp', "PRAGMA Temp_Store_Directory = '" + directory + "'"),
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
  // The directory for temporary files is the whole process's, the other connections' included.
  assert.match(String(out['temp']), /^refused: /);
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
        { call: 'c6', tool: 'typecheck', args: { files: ['made.ts'] } },
        { call: 'c5', tool: 'web_fetch', args: { url: 'https://example.com/' } },
      ],
      [{ say: 'Noted.' }],
    ),
  ]);
  assert.deepEqual(run.stops, ['Completed']);
  const results = toolResults(run.events).slice(1);
  assert.equal(results.length, 5, results.join('\n'));
  assert.match(results[0] ?? '', /this host has no JavaScript executor/);
  assert.match(results[1] ?? '', /this host has no Python executor/);
  assert.match(results[2] ?? '', /made/);
  // The host's profile has no WASI tools, so `run_command` is not one of its tools at all (P7), as on Cloudflare.
  assert.match(results[3] ?? '', /there is no tool named "run_command"/);
  // P7, 30.3: `typecheck` stays one of the tools here, and every call says why it does not run.
  assert.equal(results[4], 'Failed: typecheck does not run on this host: the sandbox of the wasmtime host runs no JavaScript engine, and the TypeScript compiler is JavaScript.');
  // The proxy in the agent component asks the host for the secrets it scans responses for. None was passed
  // to this run (no --secret), so it refuses the request before anything reaches wasi:http, and says so (E6, E8).
  const denied = run.events.filter((event) => event.kind === 'policy_denied').map((event) => JSON.stringify(event['denial']));
  assert.deepEqual(denied, ['{"kind":"Egress","denial":{"kind":"SecretUnavailable","secret":"model-key"}}']);
  const records = run.events.filter((event) => event.kind === 'egress_request').map((event) => JSON.stringify(event['record']));
  assert.equal(records.length, 1);
  assert.match(records[0] ?? '', /"rule":\{"kind":"Matched","id":"web"\}/);
  assert.match(records[0] ?? '', /"disposition":\{"kind":"Denied","denial":\{"kind":"SecretUnavailable","secret":"model-key"\}\}/);
});

test('P5, E4 to E7 on wasmtime: a secret named with --secret reaches the egress proxy in the agent and nothing else', { timeout: 900_000 }, async () => {
  const directory = tempDirectory('secret');
  const value = 'fwa-wasmtime-secret-4f1c9a';
  const withWeb = JSON.parse(config);
  // A host that never resolves (RFC 2606), so the request fails at the transport and no test reaches the network.
  withWeb.egress.rules.push({ id: 'web', roles: ['lead'], host: 'secret-check.invalid', methods: ['GET'], pathPrefix: '/' });
  const variable: unknown = withWeb.secrets.names[0].variable;
  assert.equal(typeof variable, 'string');
  const run = await session(
    directory,
    writeConfig(directory, JSON.stringify(withWeb)),
    [
      script(
        [
          { call: 'c1', tool: 'shell', args: { command: `echo "[$${String(variable)}]"` } },
          { call: 'c2', tool: 'web_fetch', args: { url: 'https://secret-check.invalid/' } },
        ],
        [{ say: 'Noted.' }],
      ),
    ],
    { [String(variable)]: value },
    [String(variable)],
  );
  assert.deepEqual(run.stops, ['Completed']);
  // The realm has no environment: the variable is empty there.
  assert.match(toolResults(run.events)[1] ?? '', /\[\]/);
  // The proxy was given the secret: it no longer refuses for want of it, and the request went to the transport.
  assert.deepEqual(run.events.filter((event) => event.kind === 'policy_denied').length, 0, JSON.stringify(run.events.filter((event) => event.kind === 'policy_denied')));
  const records = run.events.filter((event) => event.kind === 'egress_request').map((event) => JSON.stringify(event['record']));
  assert.equal(records.length, 1);
  assert.doesNotMatch(records[0] ?? '', /SecretUnavailable/);
  assert.match(records[0] ?? '', /"disposition":\{"kind":"TransportFailed"/);
  // Not in the log, nor in any file the session or the realm wrote.
  assert.ok(!JSON.stringify(run.events).includes(value), 'the secret is not in the event log');
  for (const file of filesUnder(directory)) assert.ok(!readFileSync(file).includes(value), `the secret is not in ${file}`);
});

function filesUnder(directory: string): string[] {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
}

test('P5: a configuration with a program hook does not open where the agent has no QuickJS', { timeout: 900_000 }, async () => {
  const build = await testBuild();
  const directory = tempDirectory('hooks');
  const hooked = exampleConfig({ ...DEFAULT_EXAMPLE, hooks: [{ name: 'deny-all', points: ['BeforeToolCall'], source: "return { kind: 'Deny', reason: 'no' };" }] });
  const failed = hostFails(['session', '--build', build.directory, '--dir', directory, '--config', writeConfig(directory, hooked), '--session', 'test']);
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /this host cannot run program hooks .* deny-all/);
});

/** For counting a suite's cases: none of them is run, so none opens a store. */
function unused(): never {
  throw new Error('a case was run while its suite was counted');
}

test('V4 on wasmtime: the workspace, Store and fact graph conformance suites pass on the connections the components use, over the host\'s SQLite; the Egress suite on the agent\'s egress proxy', { timeout: 900_000 }, async () => {
  const build = await testBuild();
  const lines = host(['conformance', '--component', build.conformance.path, '--dir', tempDirectory('conformance')]);
  const cases = lines.filter((line): line is { name: string; passed: boolean; error?: string } => typeof line === 'object' && line !== null && 'passed' in line);
  const failed = cases.filter((entry) => !entry.passed);
  assert.deepEqual(failed, [], failed.map((entry) => `${entry.name}: ${entry.error ?? ''}`).join('\n'));
  // Every case of each suite ran: as many as the suite has on Node.
  const store = cases.filter((entry) => entry.name.startsWith('Store: ')).length;
  const facts = cases.filter((entry) => entry.name.startsWith('SqlStore: ')).length;
  // Its cases wait (on the stand-in network, on streams, on a timer): each runs to its end inside one call.
  const egress = cases.filter((entry) => entry.name.startsWith('Egress: ')).length;
  const workspace = cases.length - store - facts - egress;
  assert.equal(store, storeConformanceCases(unused).length, 'the Store suite');
  assert.equal(facts, sqlStoreConformanceCases(unused).length, 'the fact graph\'s suite');
  assert.equal(egress, egressConformanceCases(unused).length, 'the Egress suite');
  // The suite's stand-in is the only network its cases had: the component could reach no other.
  const imports = host(['imports', '--component', build.conformance.path]).map((line) => String(line));
  assert.ok(!imports.some((name) => name.startsWith('wasi:http') || name.startsWith('wasi:sockets')), imports.join(', '));
  assert.ok(workspace >= 38, `only ${workspace} workspace cases ran`);
  process.stderr.write(`wasmtime conformance: ${cases.length} of ${cases.length} cases passed (workspace ${workspace}, Store ${store}, fact graph ${facts}, Egress ${egress})\n`);
});

test('24.3 on wasmtime: a secret named with --secret and not set is refused before anything starts, not left out', () => {
  const directory = tempDirectory('unset-secret');
  const name = 'FWA_TEST_SECRET_THAT_IS_NOT_SET';
  assert.equal(process.env[name], undefined);
  // Refused while the arguments are read: no build is opened, so none is needed here.
  const failed = hostFails(['session', '--build', directory, '--dir', directory, '--config', writeConfig(directory, config), '--session', 'test', '--secret', name]);
  assert.equal(failed.status, 2);
  assert.match(failed.stderr, /--secret names a variable that is not set: FWA_TEST_SECRET_THAT_IS_NOT_SET\n$/);
});
