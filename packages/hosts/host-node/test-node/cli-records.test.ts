// The command line's `record` and `records` (18.1, X5): a user keeps a record
// about the agent itself without going through the model. Run by Node only: it
// starts the Node entry point as its own process.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { tempDirectory } from '../test/support.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const CLI = resolve(root, 'packages/hosts/host-node/src/cli/cli.ts');
// The example with self-improvement off: a user's record is kept in every mode, since keeping one sends nothing anywhere.
const CONFIG = resolve(root, 'examples/config.claude.json');
// Made up. The command line needs the variable the configuration names to exist; nothing here calls a model.
const KEY = 'sk-ant-test-0000';

function fwa(args: readonly string[]): { readonly status: number | null; readonly stdout: string; readonly stderr: string } {
  const ran = spawnSync(process.execPath, [CLI, ...args], { cwd: root, env: { PATH: process.env['PATH'] ?? '', ANTHROPIC_API_KEY: KEY }, encoding: 'utf8', timeout: 60_000 });
  return { status: ran.status, stdout: ran.stdout, stderr: ran.stderr };
}

test('18.1, X5: `fwa record` keeps a user record in the session and `fwa records` prints it; a record that does not parse is refused and nothing is kept', () => {
  const directory = tempDirectory('cli-records');
  const session = ['--config', CONFIG, '--dir', directory];
  const bug = { kind: 'Bug', summary: 'the listing is unsorted', expected: 'names in order', actual: 'names in any order', severity: 'low', component: 'tools', reproduction: 'list a directory twice' };

  const kept = fwa(['record', ...session, JSON.stringify(bug)]);
  assert.equal(kept.status, 0, kept.stderr);
  assert.match(kept.stdout, /^\{"id":"bug-[0-9a-f]{16}","stored":true\}\n$/);

  // The same record again is the same record, seen twice: it is counted, not stored a second time.
  const again = fwa(['record', ...session, JSON.stringify(bug)]);
  assert.equal(again.status, 0, again.stderr);
  assert.equal(again.stdout, kept.stdout.replace('"stored":true', '"stored":false'));

  const improvement = fwa(['record', ...session, JSON.stringify({ kind: 'Improvement', summary: 'say which file is missing', rationale: 'the reader need not ask', component: 'tools', evidence: '' })]);
  assert.equal(improvement.status, 0, improvement.stderr);
  assert.match(improvement.stdout, /^\{"id":"improvement-[0-9a-f]{16}","stored":true\}\n$/);

  // Refused: a field is missing, the text is not JSON, the record came as two arguments, and a field that is not the user's to set.
  for (const bad of [[JSON.stringify({ kind: 'Bug', summary: 'x' })], ['not json'], ['{"kind":"Bug"', '}'], [JSON.stringify({ ...bug, origin: 'agent_observed' })], []]) {
    const refused = fwa(['record', ...session, ...bad]);
    assert.equal(refused.status, 2, `${bad.join(' ')}: ${refused.stdout}${refused.stderr}`);
    assert.equal(refused.stdout, '');
  }

  // A later process reads them back from the session's directory: every field is marked as the user's, with the build it was seen on.
  const listed = fwa(['records', ...session]);
  assert.equal(listed.status, 0, listed.stderr);
  const lines = listed.stdout.trimEnd().split('\n');
  assert.equal(lines.length, 2);
  assert.match(lines[0] ?? '', /^\{"seen":2,"filed":false,"record":\{"kind":"Bug","id":"bug-[0-9a-f]{16}","at":\d+,"cause":"user","summary":\{"value":"the listing is unsorted","origin":"user_reported"\}/);
  assert.match(lines[0] ?? '', /"reproduction":\{"value":\{"kind":"Description","text":"list a directory twice"\},"origin":"user_reported"\}/);
  assert.match(lines[0] ?? '', /"build":\{"name":"[^"]+","version":"[^"]+","commit":"[0-9a-f]{40}"/);
  assert.match(lines[1] ?? '', /^\{"seen":1,"filed":false,"record":\{"kind":"Improvement","id":"improvement-[0-9a-f]{16}"/);
  assert.equal(listed.stdout.includes('agent_observed'), false);
  // Keeping a record wrote nothing to the conversation: the log is still empty.
  const log = fwa(['log', ...session]);
  assert.equal(log.status, 0, log.stderr);
  assert.equal(log.stdout, '');
});
