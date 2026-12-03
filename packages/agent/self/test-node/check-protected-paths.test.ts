// The CI script for protected paths (18.4, X8), run as CI runs it: as its own
// process, against a repository host. The host here is a local stand-in that
// answers the two requests the script makes. Run by Node only.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, resolve } from 'node:path';
import process from 'node:process';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const SCRIPT = resolve(root, 'scripts/check-protected-paths.ts');
// Made up.
const TOKEN = 'ci-token-for-tests-41d7';

interface ListedFile {
  readonly filename: string;
  readonly status?: string;
  readonly previous_filename?: string;
}

const plain = (count: number): ListedFile[] => Array.from({ length: count }, (_, index) => ({ filename: `packages/agent/tools/src/file-${String(index)}.ts` }));

/** The files of each pull request the stand-in knows. */
const PULL_REQUESTS = new Map<string, readonly ListedFile[]>([
  ['1', [{ filename: 'packages/agent/tools/src/workspace/file-tools.ts' }, { filename: 'README.md' }]],
  // Two pages. The protected path is on the second, and only as the place a file was moved from.
  ['2', [...plain(120), { filename: 'packages/agent/tools/src/grade.ts', status: 'renamed', previous_filename: 'packages/evals/evals/src/grade.ts' }]],
  ['3', [{ filename: 'packages/egress/egress/src/proxy/proxy.ts' }, { filename: 'package.json' }]],
  ['4', plain(100)],
  // A writable file, and one only the owner may change.
  ['5', [{ filename: 'packages/agent/tools/src/workspace/file-tools.ts' }, { filename: 'packages/agent/core/src/agent/agent.ts' }, { filename: 'Makefile' }]],
  // Tests: one added, one changed, one renamed, one removed, and one added where no test directory is.
  [
    '6',
    [
      { filename: 'packages/agent/core/test/new-case.test.ts', status: 'added' },
      { filename: 'packages/agent/core/test/turns.test.ts', status: 'modified' },
      { filename: 'packages/agent/tools/test/moved.test.ts', status: 'renamed', previous_filename: 'packages/agent/tools/test/tools.test.ts' },
      { filename: 'packages/agent/ext/test/x.test.ts', status: 'removed' },
    ],
  ],
  ['7', [{ filename: 'packages/agent/core/test/new-case.test.ts', status: 'added' }, { filename: 'docs/notes/new.md', status: 'added' }]],
]);

const labelled: { readonly pullRequest: string; readonly body: string }[] = [];
const asked: string[] = [];

const host = createServer((request, response) => {
  const url = new URL(request.url ?? '/', 'http://host');
  asked.push(`${request.method ?? ''} ${url.pathname}${url.search}`);
  const answer = (status: number, body: string): void => {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(body);
  };
  if (request.headers.authorization !== `Bearer ${TOKEN}`) return answer(401, '{"message":"Bad credentials"}');
  const files = /^\/repos\/acme\/app\/pulls\/(\d+)\/files$/.exec(url.pathname);
  if (request.method === 'GET' && files !== null) {
    const known = PULL_REQUESTS.get(files[1] ?? '');
    if (known === undefined) return answer(500, '{"message":"Server Error"}');
    const size = Number(url.searchParams.get('per_page'));
    const page = Number(url.searchParams.get('page'));
    return answer(200, JSON.stringify(known.slice((page - 1) * size, page * size)));
  }
  const labels = /^\/repos\/acme\/app\/issues\/(\d+)\/labels$/.exec(url.pathname);
  if (request.method === 'POST' && labels !== null) {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => (body += chunk));
    request.on('end', () => {
      labelled.push({ pullRequest: labels[1] ?? '', body });
      answer(200, '[{"name":"needs-owner"}]');
    });
    return undefined;
  }
  return answer(404, '{"message":"Not Found"}');
});

let api = '';
before(async () => {
  await new Promise<void>((listening) => host.listen(0, '127.0.0.1', listening));
  const address = host.address() as AddressInfo;
  api = `http://127.0.0.1:${String(address.port)}`;
});
after(async () => {
  await new Promise((closed) => host.close(closed));
});

interface Ran {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs the script. Started without blocking, since the host it asks lives in this process. */
function check(args: readonly string[], env: Record<string, string>): Promise<Ran> {
  return new Promise((done, failed) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], { cwd: root, env: { PATH: process.env['PATH'] ?? '', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
    child.on('error', failed);
    child.on('close', (code) => done({ code, stdout, stderr }));
  });
}

/** The account the agent opens pull requests as, in these tests. */
const AGENT_ACCOUNT = 'the-agent-bot';

function pullRequest(number: string, changedFiles: number, author: string): string[] {
  return ['--api', api, '--repository', 'acme/app', '--pull-request', number, '--changed-files', String(changedFiles), '--author', author, '--owner', 'the-owner', '--agent-account', AGENT_ACCOUNT, '--token-env', 'CI_TOKEN'];
}

const env = { CI_TOKEN: TOKEN };

test('18.4: a pull request touching no protected path passes and is not labelled', async () => {
  const ran = await check(pullRequest('1', 2, 'the-agent'), env);
  assert.equal(ran.code, 0, ran.stderr);
  assert.equal(ran.stdout, 'No protected path is touched.\n');
  assert.equal(labelled.filter((entry) => entry.pullRequest === '1').length, 0);
});

test('18.4, X8: a pull request that moves a file out of a protected directory, listed on a later page, is labelled and fails', async () => {
  const ran = await check(pullRequest('2', 121, 'the-agent'), env);
  assert.equal(ran.code, 1, ran.stdout + ran.stderr);
  assert.match(ran.stdout, /^This pull request touches 1 protected path\(s\) and needs the owner \(18\.4\)\. This check fails until the owner decides\.\n- packages\/evals\/evals\/src\/grade\.ts \(evaluation harness and graders\)\nLabelled "needs-owner"\.\n$/);
  assert.deepEqual(labelled.filter((entry) => entry.pullRequest === '2'), [{ pullRequest: '2', body: '{"labels":["needs-owner"]}' }]);
  // Both pages were read, and nothing else was asked of the host: no approval, no merge.
  assert.deepEqual(asked.filter((line) => line.includes('/2/')), ['GET /repos/acme/app/pulls/2/files?per_page=100&page=1', 'GET /repos/acme/app/pulls/2/files?per_page=100&page=2', 'POST /repos/acme/app/issues/2/labels']);
});

test('18.4: the owner’s own pull request touching protected paths is labelled and passes', async () => {
  const ran = await check(pullRequest('3', 2, 'the-owner'), env);
  assert.equal(ran.code, 0, ran.stderr);
  assert.match(ran.stdout, /^This pull request touches 2 protected path\(s\)\. The owner opened it\.\n- packages\/egress\/egress\/src\/proxy\/proxy\.ts \(egress\)\n- package\.json \(dependencies\)\nLabelled "needs-owner"\.\n$/);
  assert.equal(labelled.filter((entry) => entry.pullRequest === '3').length, 1);
  // The same change from anyone else fails.
  assert.equal((await check(pullRequest('3', 2, 'someone-else'), env)).code, 1);
});

test('18.4: when the host lists fewer files than the pull request changes, the check fails and labels, even for the owner', async () => {
  const ran = await check(pullRequest('4', 101, 'the-owner'), env);
  assert.equal(ran.code, 1, ran.stdout + ran.stderr);
  assert.match(ran.stdout, /^The repository host listed 100 changed file\(s\) of 101\./);
  assert.equal(labelled.filter((entry) => entry.pullRequest === '4').length, 1);
});

test('18.4: a host that cannot be asked, a wrong token or a missing option is never a pass', async () => {
  const failing = await check(pullRequest('9', 1, 'the-owner'), env);
  assert.equal(failing.code, 1);
  assert.equal(failing.stderr, 'listing the changed files failed: the host answered 500\n');

  const refused = await check(pullRequest('1', 2, 'the-owner'), { CI_TOKEN: 'another-token' });
  assert.equal(refused.code, 1);
  assert.equal(refused.stderr, 'listing the changed files failed: the host answered 401\n');

  const unset = await check(pullRequest('1', 2, 'the-owner'), {});
  assert.equal(unset.code, 2);
  assert.equal(unset.stderr, 'the variable CI_TOKEN named by --token-env is not set\n');

  const missing = await check(pullRequest('1', 2, 'the-owner').slice(0, -2), env);
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /^every option is required/);

  // Whether the agent has an account is said, exactly once, and never the owner's or an empty one.
  const named = pullRequest('1', 2, 'the-owner');
  const at = named.indexOf('--agent-account');
  const neither = [...named.slice(0, at), ...named.slice(at + 2)];
  for (const args of [neither, [...named, '--no-agent-account']]) {
    const ran = await check(args, env);
    assert.equal(ran.code, 2, ran.stdout);
    assert.equal(ran.stderr, 'give exactly one of --agent-account <account the agent opens pull requests as> and --no-agent-account\n');
  }
  for (const [login, problem] of [['', /is empty/], ['The-Owner', /is the owner's/]] as const) {
    const args = pullRequest('1', 2, 'the-owner');
    args[at + 1] = login;
    const ran = await check(args, env);
    assert.equal(ran.code, 2, ran.stdout);
    assert.match(ran.stderr, problem);
  }

  for (const [option, value] of [['--repository', 'acme/app/../other'], ['--pull-request', '1/merge'], ['--changed-files', '1.5'], ['--api', `${api}/?x=1`]] as const) {
    const args = pullRequest('1', 2, 'the-owner');
    args[args.indexOf(option) + 1] = value;
    const odd = await check(args, env);
    assert.equal(odd.code, 2, `${option} ${value}: ${odd.stdout}${odd.stderr}`);
  }
  // The token is not printed.
  for (const ran of [failing, refused, unset, missing]) assert.equal((ran.stdout + ran.stderr).includes(TOKEN), false);
});

test('18.4, X12: the agent\u2019s own pull request passes when it changes only agent-writable paths, and fails and is labelled otherwise', async () => {
  const clear = await check(pullRequest('1', 2, AGENT_ACCOUNT), env);
  assert.equal(clear.code, 0, clear.stderr);
  assert.equal(clear.stdout, 'No protected path is touched.\n');

  const outside = await check(pullRequest('5', 3, AGENT_ACCOUNT), env);
  assert.equal(outside.code, 1, outside.stdout + outside.stderr);
  assert.match(
    outside.stdout,
    /^The agent's account opened this pull request, and it changes 2 path\(s\) the agent may not write \(18\.4, X12\)\..*\n- packages\/agent\/core\/src\/agent\/agent\.ts \(policy enforcement\)\n- Makefile \(on no entry of the agent-writable list\)\nLabelled "needs-owner"\.\n$/,
  );
  assert.equal(labelled.filter((entry) => entry.pullRequest === '5').length, 1);

  // A person's pull request with the same files is only labelled for what is protected, and fails until the owner decides.
  const person = await check(pullRequest('5', 3, 'someone'), env);
  assert.equal(person.code, 1);
  assert.match(person.stdout, /^This pull request touches 1 protected path\(s\) and needs the owner/);
});

test('18.4: with --no-agent-account, a pull request from the would-be agent account is a person\u2019s', async () => {
  const named = pullRequest('5', 3, AGENT_ACCOUNT);
  const at = named.indexOf('--agent-account');
  const ran = await check([...named.slice(0, at), '--no-agent-account', ...named.slice(at + 2)], env);
  assert.equal(ran.code, 1, ran.stdout + ran.stderr);
  assert.match(ran.stdout, /^This pull request touches 1 protected path\(s\) and needs the owner/);
});

test('18.4, X12: the agent\u2019s own pull request may add tests, and fails when it changes, renames or removes one that is there', async () => {
  const added = await check(pullRequest('7', 2, AGENT_ACCOUNT), env);
  assert.equal(added.code, 0, added.stdout + added.stderr);
  assert.equal(added.stdout, 'No protected path is touched.\n');

  const changed = await check(pullRequest('6', 4, AGENT_ACCOUNT), env);
  assert.equal(changed.code, 1, changed.stdout + changed.stderr);
  const addOnly = 'a file that is there already, where the agent may only add files';
  assert.match(changed.stdout, /changes 3 path\(s\) the agent may not write/);
  for (const path of ['packages/agent/core/test/turns.test.ts', 'packages/agent/tools/test/tools.test.ts']) assert.ok(changed.stdout.includes(`\n- ${path} (${addOnly})`), path);
  // The ext package is protected whole: its tests may not even be removed by the agent.
  assert.ok(changed.stdout.includes('\n- packages/agent/ext/test/x.test.ts (policy enforcement)'), changed.stdout);
  assert.doesNotMatch(changed.stdout, /new-case|moved\.test/);
});
