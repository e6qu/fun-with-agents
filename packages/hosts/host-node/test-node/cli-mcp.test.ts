// `fwa mcp serve` as another agent runs it (29.3, I3): a process started with
// a role, spoken to over standard input and output by a scripted MCP client,
// one JSON-RPC message per line. No MCP client library is a dependency of
// this repository, so the client here is the protocol written out by hand,
// both eras of it. Run by Node only: it starts the Node entry point.
//
// The session has no model of its own to call: the client chooses every
// call, so no fake model is loaded, and the key is made up.

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { none } from '@fwa/core';
import { readSignalDirectory } from '../src/observability/signal-files.ts';
import { exhaustRecovery } from './recovery-fixture.ts';
import { tempDirectory } from '../test/support.ts';

const root = resolve(import.meta.dirname, '../../../..');
const CLI = resolve(root, 'packages/hosts/host-node/src/cli/cli.ts');
const EXAMPLE = resolve(root, 'examples/config.claude.json');
const REALM = resolve(root, 'examples/sandbox.json');
const ENV = { PATH: process.env['PATH'] ?? '', ANTHROPIC_API_KEY: 'sk-ant-test-0000' };

const MODERN = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientCapabilities': {},
  'io.modelcontextprotocol/clientInfo': { name: 'scripted-client', version: '1' },
};

type Bag = { readonly [key: string]: unknown };

interface Answer {
  readonly id: number | string | null;
  readonly result?: Bag;
  readonly error?: { readonly code: number; readonly message: string; readonly data?: Bag };
}

/**
 * The example configuration, with a hook that refuses reading `secret.txt`
 * and a role that holds `write_file` but may only read the workspace.
 */
function config(directory: string): string {
  const raw = JSON.parse(readFileSync(EXAMPLE, 'utf8')) as {
    roles: { name: string; tools: string[]; paths: { prefix: string; access: string }[] }[];
    hooks: unknown[];
    egressServe: { missingOutputLimit: unknown[] };
  };
  const reviewer = raw.roles.find((role) => role.name === 'reviewer');
  assert.ok(reviewer !== undefined);
  raw.roles.push({ ...reviewer, name: 'read-only-writer', tools: [...reviewer.tools, 'write_file'], paths: reviewer.paths.map((rule) => ({ ...rule, access: 'Read' })) });
  raw.egressServe.missingOutputLimit.push({ role: 'read-only-writer', anthropic: { kind: 'Refuse' }, openai: { kind: 'Refuse' } });
  raw.hooks = [
    {
      kind: 'Program',
      name: 'no-secret-file',
      points: ['BeforeToolCall'],
      filter: { tools: { kind: 'Only', values: ['read_file'] }, roles: { kind: 'Any' }, hosts: { kind: 'Any' } },
      source: `if (JSON.stringify(event).includes("secret.txt")) return { kind: "Deny", reason: "secret.txt is not read over MCP" }; return { kind: "Allow" };`,
    },
  ];
  const file = join(directory, 'config.json');
  writeFileSync(file, JSON.stringify(raw));
  return file;
}

interface Client {
  readonly child: ChildProcessWithoutNullStreams;
  /** Sends a request and waits for its answer. */
  readonly ask: (method: string, params: Bag) => Promise<Answer>;
  /** Sends a request without waiting; `answer` waits for it. */
  readonly send: (method: string, params: Bag) => number;
  readonly answer: (id: number | null) => Promise<Answer>;
  readonly notify: (method: string, params: Bag) => void;
  /** Writes a line as it is, for the malformed ones. */
  readonly raw: (line: string) => void;
  /** Closes standard input, as a client that is done does, and waits for the process to end. */
  readonly close: () => Promise<{ readonly code: number | null; readonly stdout: string; readonly stderr: string }>;
}

function serve(configFile: string, directory: string, role: string, extra: readonly string[] = []): Client {
  const child = spawn(process.execPath, [CLI, 'mcp', 'serve', '--config', configFile, '--dir', directory, '--role', role, ...extra], { cwd: root, env: ENV, stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  let pending = '';
  const answers = new Map<string, Answer>();
  const waiting: (() => void)[] = [];
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => (stderr += chunk));
  child.stdout.on('data', (chunk: string) => {
    stdout += chunk;
    pending += chunk;
    const lines = pending.split('\n');
    pending = lines.pop() ?? '';
    for (const line of lines) {
      // Standard output carries the protocol alone: every line is one JSON-RPC message.
      const message = JSON.parse(line) as Answer;
      answers.set(JSON.stringify(message.id), message);
    }
    for (const wake of waiting.splice(0)) wake();
  });
  const ended = new Promise<number | null>((done) => child.once('close', (code) => done(code)));
  let next = 1;
  const write = (message: Bag): void => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  };
  const answer = async (id: number | null): Promise<Answer> => {
    const key = JSON.stringify(id);
    const deadline = Date.now() + 90_000;
    for (;;) {
      const found = answers.get(key);
      if (found !== undefined) {
        answers.delete(key);
        return found;
      }
      if (child.exitCode !== null) throw new Error(`the server ended before answering ${key}; it wrote: ${stderr}`);
      if (Date.now() > deadline) throw new Error(`no answer to ${key}; standard error: ${stderr}`);
      await new Promise<void>((wake) => {
        waiting.push(wake);
        setTimeout(wake, 200);
      });
    }
  };
  const send = (method: string, params: Bag): number => {
    const id = next++;
    write({ id, method, params });
    return id;
  };
  return {
    child,
    send,
    answer,
    ask: (method, params) => answer(send(method, params)),
    notify: (method, params) => write({ method, params }),
    raw: (line) => child.stdin.write(`${line}\n`),
    close: async () => {
      child.stdin.end();
      const code = await ended;
      return { code, stdout, stderr };
    },
  };
}

/** A trace and span of the MCP client's, made up. */
const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
const PARENT_SPAN = '00f067aa0ba902b7';

function modern(params: Bag = {}): Bag {
  return { ...params, _meta: MODERN };
}

function call(name: string, args: Bag): Bag {
  return modern({ name, arguments: args });
}

function said(answer: Answer): { readonly text: string; readonly isError: boolean } {
  assert.equal(answer.error, undefined, JSON.stringify(answer.error));
  const result = answer.result;
  assert.ok(result !== undefined);
  const content = result['content'] as readonly { type: string; text: string }[];
  assert.equal(content.length, 1);
  assert.equal(content[0]?.type, 'text');
  return { text: content[0]?.text ?? '', isError: result['isError'] === true };
}

function log(configFile: string, directory: string): string {
  const ran = spawnSync(process.execPath, [CLI, 'log', '--config', configFile, '--dir', directory], { cwd: root, env: ENV, encoding: 'utf8', timeout: 60_000 });
  assert.equal(ran.status, 0, ran.stderr);
  return ran.stdout;
}

test('29.3, I3: a client of revision 2026-07-28 lists the role\'s tools and calls them, each call checked by the session and written to its log', async () => {
  const directory = tempDirectory('mcp-serve');
  const configFile = config(directory);
  const sessionDir = join(directory, 'session');
  const client = serve(configFile, sessionDir, 'implementer');

  const discovered = await client.ask('server/discover', modern());
  assert.deepEqual(discovered.result?.['supportedVersions'], ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26']);
  assert.equal(discovered.result?.['resultType'], 'complete');

  const listed = await client.ask('tools/list', modern());
  const names = (listed.result?.['tools'] as readonly { name: string; inputSchema: Bag }[]).map((tool) => tool.name);
  // The role's tools, and nothing the role does not hold.
  assert.ok(names.includes('write_file') && names.includes('shell'), names.join(', '));
  assert.ok(!names.includes('spawn') && !names.includes('web_fetch') && !names.includes('self_config'), names.join(', '));
  assert.equal(listed.result?.['cacheScope'], 'private');

  // The client's trace context, as the MCP conventions of OpenTelemetry carry it in `_meta`.
  const traced = { name: 'write_file', arguments: { path: 'notes.txt', content: 'from the other agent' }, _meta: { ...MODERN, traceparent: `00-${TRACE_ID}-${PARENT_SPAN}-01` } };
  assert.deepEqual(said(await client.ask('tools/call', traced)), { text: 'added /workspace/notes.txt', isError: false });
  assert.deepEqual(said(await client.ask('tools/call', call('read_file', { path: 'notes.txt' }))), { text: 'from the other agent', isError: false });
  // A message is a line ended by LF alone: U+2028 and U+2029, which JSON text may hold unescaped, do not end it.
  assert.deepEqual(said(await client.ask('tools/call', call('write_file', { path: 'separators.txt', content: 'one\u2028two\u2029three' }))), { text: 'added /workspace/separators.txt', isError: false });
  assert.deepEqual(said(await client.ask('tools/call', call('read_file', { path: 'separators.txt' }))), { text: 'one\u2028two\u2029three', isError: false });

  // A hook decides, as it would for this agent's own model.
  await client.ask('tools/call', call('write_file', { path: 'secret.txt', content: 'x' }));
  const hooked = said(await client.ask('tools/call', call('read_file', { path: 'secret.txt' })));
  assert.equal(hooked.isError, true);
  assert.match(hooked.text, /secret\.txt is not read over MCP/);

  // A tool the role does not hold is not run.
  const foreign = said(await client.ask('tools/call', call('web_fetch', { url: 'https://example.com/' })));
  assert.equal(foreign.isError, true);
  assert.match(foreign.text, /web_fetch/);

  // A revision this server does not speak is refused with the ones it does.
  const old = await client.ask('tools/list', { _meta: { ...MODERN, 'io.modelcontextprotocol/protocolVersion': '2030-01-01' } });
  assert.equal(old.error?.code, -32022);
  assert.deepEqual(old.error?.data?.['requested'], '2030-01-01');

  const ended = await client.close();
  assert.equal(ended.code, 0, ended.stderr);

  const written = log(configFile, sessionDir);
  assert.match(written, /tool_call\t→ write_file/);
  assert.match(written, /tool_result\t {2}ok: from the other agent/);
  assert.match(written, /policy_denied\t {2}denied by hook "no-secret-file": secret\.txt is not read over MCP/);
  assert.match(written, /policy_denied\t {2}denied: no policy rule allows tool "[a-z_]+" for role "[^"]+"/);

  // 31, OB2: the call is a server span in the client's trace, and the turn it ran in is inside it.
  const spans = readSignalDirectory(join(sessionDir, 'signals'), { kinds: ['Span'], session: none, agent: none, component: none, level: none, since: none, until: none, limit: 10_000 }).flatMap((signal) => (signal.kind === 'Span' ? [signal] : []));
  const request = spans.find((span) => span.name === 'tools/call write_file' && span.context.traceId === TRACE_ID);
  assert.ok(request !== undefined, spans.map((span) => span.name).join(', '));
  assert.equal(request.spanKind, 'Server');
  assert.deepEqual(request.parent, { kind: 'Some', value: PARENT_SPAN });
  const turn = spans.find((span) => span.name === 'invoke_agent' && span.parent.kind === 'Some' && span.parent.value === request.context.spanId);
  assert.ok(turn !== undefined, 'the turn the call ran in is in the request\'s span');
  // The stand-in model's calls are in the same trace.
  assert.ok(spans.some((span) => span.name.startsWith('chat ') && span.context.traceId === TRACE_ID));
});

test('29.3: a client that starts with initialize is served by that handshake, and a session keeps the role it was made with', async () => {
  const directory = tempDirectory('mcp-serve-legacy');
  const configFile = config(directory);
  const sessionDir = join(directory, 'session');
  const client = serve(configFile, sessionDir, 'implementer');

  // Before the handshake, a request without `_meta` says what is wrong.
  const early = await client.ask('tools/list', {});
  assert.equal(early.error?.code, -32602);

  const initialized = await client.ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'scripted-client', version: '1' } });
  assert.equal(initialized.result?.['protocolVersion'], '2025-06-18');
  assert.deepEqual(initialized.result?.['capabilities'], { tools: { listChanged: false } });
  client.notify('notifications/initialized', {});
  assert.deepEqual((await client.ask('ping', {})).result, {});
  const listed = await client.ask('tools/list', {});
  assert.equal(listed.result?.['resultType'], undefined);
  assert.deepEqual(said(await client.ask('tools/call', { name: 'write_file', arguments: { path: 'a.txt', content: 'one' } })), { text: 'added /workspace/a.txt', isError: false });

  // Not JSON, and not a request: each said, and the server goes on.
  client.raw('this is not json');
  assert.equal((await client.answer(null)).error?.code, -32700);
  assert.equal((await client.ask('resources/list', {})).error?.code, -32601);
  assert.equal((await client.close()).code, 0);

  // The same session again, by the same role: its work is there.
  const again = serve(configFile, sessionDir, 'implementer');
  assert.deepEqual(said(await again.ask('tools/call', call('read_file', { path: 'a.txt' }))), { text: 'one', isError: false });
  assert.equal((await again.close()).code, 0);

  const fork = spawnSync(process.execPath, [CLI, 'sessions', 'fork', 'session', 'copy', '--dir', directory], { env: ENV, encoding: 'utf8' });
  assert.equal(fork.status, 0, fork.stderr);
  assert.equal(readFileSync(join(directory, 'copy', 'mcp-serve-role'), 'utf8'), 'implementer\n');
  const copy = serve(configFile, join(directory, 'copy'), 'implementer');
  assert.deepEqual(said(await copy.ask('tools/call', call('read_file', { path: 'a.txt' }))), { text: 'one', isError: false });
  assert.equal((await copy.close()).code, 0);

  // By another role: refused, before anything is opened.
  const other = spawnSync(process.execPath, [CLI, 'mcp', 'serve', '--config', configFile, '--dir', sessionDir, '--role', 'reader'], { cwd: root, env: ENV, encoding: 'utf8', input: '' });
  assert.equal(other.status, 1);
  assert.equal(other.stdout, '');
  assert.match(other.stderr, /made by fwa mcp serve for role "implementer"/);
});

test('29.3, S6: a role served over MCP is contained: its path rules refuse a write, and its programs reach neither the network nor the host\'s files', async () => {
  const directory = tempDirectory('mcp-serve-contained');
  const configFile = config(directory);

  const reader = serve(configFile, join(directory, 'reader'), 'read-only-writer');
  const refused = said(await reader.ask('tools/call', call('write_file', { path: 'x.txt', content: 'x' })));
  assert.equal(refused.isError, true);
  assert.match(refused.text, /\/workspace/);
  assert.equal((await reader.close()).code, 0);

  const runner = serve(configFile, join(directory, 'runner'), 'test-runner');
  const program = said(
    await runner.ask(
      'tools/call',
      call('run_code', {
        code: `const out = [];
for (const [name, run] of [["fetch", () => fetch("https://example.com")], ["process", () => process.env], ["require", () => require("node:fs")]]) {
  try { await run(); out.push(name + ": ALLOWED"); } catch { out.push(name + ": denied"); }
}
console.log(out.join(", "));`,
      }),
    ),
  );
  assert.match(program.text, /fetch: denied, process: denied, require: denied/);
  const shell = said(await runner.ask('tools/call', call('shell', { command: 'cat /etc/hostname' })));
  assert.equal(shell.isError, true);
  assert.match(shell.text, /no such file or directory: \/etc\/hostname/);
  const net = said(await runner.ask('tools/call', call('shell', { command: 'curl https://example.com/' })));
  assert.equal(net.isError, true);
  assert.equal((await runner.close()).code, 0);
});

test('29.3, section 28: a served role can work in a named sandbox, whose working tree its other sessions share', async () => {
  const directory = tempDirectory('mcp-serve-named');
  const configFile = config(directory);
  const where = ['--sandbox', 'shared', '--sandboxes', join(directory, 'sandboxes')];
  try {
    // Made inside the try: a create that fails or times out after starting the process still has it stopped below.
    const made = spawnSync(process.execPath, [CLI, 'sandbox', 'create', 'shared', '--sandboxes', join(directory, 'sandboxes'), '--config', REALM], { cwd: root, env: ENV, encoding: 'utf8', timeout: 120_000 });
    assert.equal(made.status, 0, made.stderr);
    const writer = serve(configFile, join(directory, 'writer'), 'implementer', where);
    assert.deepEqual(said(await writer.ask('tools/call', call('write_file', { path: 'shared.txt', content: 'left for the reader' }))), { text: 'added /workspace/shared.txt', isError: false });
    assert.equal((await writer.close()).code, 0);
    const reader = serve(configFile, join(directory, 'reader'), 'reader', where);
    assert.deepEqual(said(await reader.ask('tools/call', call('read_file', { path: 'shared.txt' }))), { text: 'left for the reader', isError: false });
    assert.equal((await reader.close()).code, 0);
  } finally {
    spawnSync(process.execPath, [CLI, 'sandbox', 'stop', 'shared', '--sandboxes', join(directory, 'sandboxes')], { cwd: root, env: ENV, encoding: 'utf8', timeout: 120_000 });
    // Whether or not the stop reached it: a sandbox's process whose records are gone ends within five seconds.
    rmSync(join(directory, 'sandboxes'), { recursive: true, force: true });
  }
});

test('29.3: a role that holds spawn, and a command line without a role, are refused, and nothing is written to standard output', () => {
  const directory = tempDirectory('mcp-serve-refused');
  const configFile = config(directory);
  const lead = spawnSync(process.execPath, [CLI, 'mcp', 'serve', '--config', configFile, '--dir', join(directory, 'lead'), '--role', 'lead'], { cwd: root, env: ENV, encoding: 'utf8', input: '' });
  assert.equal(lead.status, 1);
  assert.equal(lead.stdout, '');
  assert.match(lead.stderr, /role "lead" holds spawn and spawn_workflow/);

  const missing = spawnSync(process.execPath, [CLI, 'mcp', 'serve', '--config', configFile, '--dir', join(directory, 'x')], { cwd: root, env: ENV, encoding: 'utf8', input: '' });
  assert.equal(missing.status, 2);
  assert.equal(missing.stdout, '');
  assert.match(missing.stderr, /needs --role <role>/);

  const unknown = spawnSync(process.execPath, [CLI, 'mcp', 'serve', '--config', configFile, '--dir', join(directory, 'x'), '--role', 'nobody'], { cwd: root, env: ENV, encoding: 'utf8', input: '' });
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /no role "nobody"/);
});

test('29.3, 30.1: --project imports a directory into the served session before the first call, once, and `fwa export --to` takes the changes back', async () => {
  const directory = tempDirectory('mcp-serve-project');
  const configFile = config(directory);
  const app = join(directory, 'app');
  const other = join(directory, 'other');
  mkdirSync(app);
  mkdirSync(other);
  writeFileSync(join(app, 'README.md'), '# app\n');
  const sessionDir = join(directory, 'session');

  const first = serve(configFile, sessionDir, 'implementer', ['--project', app]);
  assert.deepEqual(said(await first.ask('tools/call', call('read_file', { path: 'README.md' }))), { text: '# app\n', isError: false });
  assert.deepEqual(said(await first.ask('tools/call', call('write_file', { path: 'README.md', content: '# app, changed\n' }))), { text: 'modified /workspace/README.md', isError: false });
  const ended = await first.close();
  assert.equal(ended.code, 0);
  assert.match(ended.stderr, /imported 1 files \(6 bytes\) from /);

  // Served again with the same project: not imported again, so the change stays.
  writeFileSync(join(app, 'README.md'), '# app, changed on disk\n');
  const again = serve(configFile, sessionDir, 'implementer', ['--project', app]);
  assert.deepEqual(said(await again.ask('tools/call', call('read_file', { path: 'README.md' }))), { text: '# app, changed\n', isError: false });
  assert.doesNotMatch((await again.close()).stderr, /imported/);

  // Another project into the same session is refused, before anything is served.
  const elsewhere = spawnSync(process.execPath, [CLI, 'mcp', 'serve', '--config', configFile, '--dir', sessionDir, '--role', 'implementer', '--project', other], { cwd: root, env: ENV, encoding: 'utf8', input: '' });
  assert.equal(elsewhere.status, 1);
  assert.equal(elsewhere.stdout, '');
  assert.match(elsewhere.stderr, /was imported from .*app, not .*other/);

  // The export compares with what was imported: the file changed on disk since is named, and nothing is written.
  const blocked = spawnSync(process.execPath, [CLI, 'export', '--to', app, '--config', configFile, '--dir', sessionDir], { cwd: root, env: ENV, encoding: 'utf8', timeout: 60_000 });
  assert.notEqual(blocked.status, 0);
  writeFileSync(join(app, 'README.md'), '# app\n');
  const exported = spawnSync(process.execPath, [CLI, 'export', '--to', app, '--config', configFile, '--dir', sessionDir], { cwd: root, env: ENV, encoding: 'utf8', timeout: 60_000 });
  assert.equal(exported.status, 0, exported.stderr);
  assert.equal(readFileSync(join(app, 'README.md'), 'utf8'), '# app, changed\n');

  // A session `fwa import` made is still not served: its agent was made with the configuration's root role.
  const imported = join(directory, 'imported');
  const made = spawnSync(process.execPath, [CLI, 'import', other, '--config', configFile, '--dir', imported], { cwd: root, env: ENV, encoding: 'utf8', timeout: 60_000 });
  assert.equal(made.status, 0, made.stderr);
  const refused = spawnSync(process.execPath, [CLI, 'mcp', 'serve', '--config', configFile, '--dir', imported, '--role', 'implementer'], { cwd: root, env: ENV, encoding: 'utf8', input: '' });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /not made by fwa mcp serve; use a new directory \(with --project <dir> to import a project into it\)/);
});

test('policy and mcp serve load the configured hooks file and enforce its tool denials', async () => {
  const directory = tempDirectory('mcp-hooks-file');
  const file = config(directory);
  const path = join(directory, 'hooks.json');
  writeFileSync(path, JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Write', hooks: [{ type: 'command', command: 'echo denied-by-hook >&2; exit 2' }] }] } }));
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), hooksFile: { kind: 'File', path } }));
  const policy = spawnSync(process.execPath, [CLI, 'policy', '--config', file], { env: ENV, encoding: 'utf8' });
  assert.equal(policy.status, 0, policy.stderr);
  const client = serve(file, join(directory, 'work'), 'implementer');
  try {
    const result = said(await client.ask('tools/call', call('write_file', { path: 'file.txt', content: 'hello' })));
    assert.equal(result.isError, true);
    assert.match(result.text, /denied-by-hook/);
  } finally {
    await client.close();
  }
});

test('MCP answers every call on a halted session without waiting for a turn', async () => {
  const directory = tempDirectory('mcp-halted');
  const configFile = config(directory);
  const sessionDir = join(directory, 'session');
  const first = serve(configFile, sessionDir, 'implementer');
  await first.ask('tools/call', call('read_file', { path: 'example.txt' }));
  assert.equal((await first.close()).code, 0);
  exhaustRecovery(sessionDir);
  const client = serve(configFile, sessionDir, 'implementer');
  try {
    const requests = [1, 2].map(() => client.ask('tools/call', call('read_file', { path: 'example.txt' })));
    for (const response of await Promise.all(requests)) {
      const result = said(response);
      assert.equal(result.isError, true);
      assert.match(result.text, /halted|RecoveryFailed/);
    }
  } finally {
    await client.close();
  }
});
