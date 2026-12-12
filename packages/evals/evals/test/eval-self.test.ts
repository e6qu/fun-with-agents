// X12, 17.2: what the agent can read of itself (`/self`) holds no held-out
// task, no grader, no reference run, no regression case, no result log and no
// part of the harness. The test opens a real session and reads every file of
// `/self` in its workspace.

import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { WorkspacePath } from '@fwa/core';
import { AGENT_WRITABLE, PROTECTED_PATHS, SUITES_IN_SELF, isAgentWritable } from '@fwa/self';
import { loadSuite, repositorySuite } from '../protected/harness/index.ts';
import { scriptedProvider } from '../src/index.ts';
import { configText, repository } from './eval-support.ts';
import { mainState, open, tempDirectory, text } from './support.ts';

function filesUnder(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    return statSync(path).isDirectory() ? filesUnder(path) : [path];
  });
}

test('X12, 17.2, V11: /self holds only the src directories of the packages and the pure packages\' suites: no held-out task, grader, reference run, regression case, result log or harness file is in it', async () => {
  const opened = await open(tempDirectory('eval-self'), configText, scriptedProvider('anthropic', []).provider);
  const self = new Map<string, string>();
  try {
    const base = WorkspacePath.parse('/self');
    assert.ok(base.ok);
    const layer = mainState(opened).layer;
    const found = await opened.workspace.fs({ kind: 'Glob', layer, base: base.value, pattern: '**/*' });
    assert.ok(found.kind === 'Globbed');
    for (const path of found.paths) {
      const read = await opened.workspace.fs({ kind: 'Read', layer, path, range: { kind: 'Whole' } });
      // A directory is not read; every file is.
      if (read.kind === 'ReadDone') self.set(path, text(read.content.bytes));
    }
  } finally {
    await opened.workspace.terminate();
  }
  const paths = [...self.keys()];
  assert.ok(paths.length > 100, `the whole of /self was read (${paths.length} files)`);
  assert.ok(self.has('/self/docs/DESIGN.md') && self.has('/self/manifest.json'));
  // The agent's side of an evaluation is its own code and is there.
  assert.ok(self.has('/self/src/evals/evals/src/drivers/eval-driver.ts') && self.has('/self/src/evals/evals/src/drivers/replay-driver.ts'));

  // The structure: every source file of /self is a file of some package's src directory, or of the test directory of a
  // package named in SUITES_IN_SELF, and nothing else of a package is.
  const sources = paths.filter((path) => path.startsWith('/self/src/'));
  const suites = new Set(SUITES_IN_SELF);
  for (const path of sources) {
    const inPackage = path.slice('/self/src/'.length);
    const [component = '', name = '', part = ''] = inPackage.split('/');
    assert.ok(part === 'src' || (part === 'test' && suites.has(`${component}/${name}`)), `${path} is under a src directory, or a suite in SUITES_IN_SELF`);
    assert.ok(existsSync(join(repository, 'packages', inPackage)), `${path} is a file of the repository`);
  }
  // V11: the pure packages' suites are there, each file of each, and the agent may change none of them (18.4).
  for (const suite of SUITES_IN_SELF) {
    const files = filesUnder(join(repository, 'packages', suite, 'test')).filter((file) => file.endsWith('.ts'));
    assert.ok(files.length > 0, `${suite} has a suite`);
    for (const file of files) {
      const inPackages = file.slice(join(repository, 'packages').length + 1);
      assert.equal(self.get(`/self/src/${inPackages}`), readFileSync(file, 'utf8'), `${inPackages} is in /self as it is in the repository`);
      assert.equal(isAgentWritable(AGENT_WRITABLE, PROTECTED_PATHS, `packages/${inPackages}`), false, `packages/${inPackages} is not agent-writable`);
    }
  }
  for (const path of paths) {
    assert.equal(/\/protected\/|\/tasks\/|\/held-out\/|\/graders\/|\/reference\/|\/regression\/|\.jsonl$/.test(path), false, `${path} is not of the evaluation suite`);
  }

  // The content. No file of the protected location is in /self, whole or (for what is distinctive in it) in part.
  const guarded = filesUnder(join(repository, 'packages/evals/evals/protected'));
  assert.ok(guarded.some((file) => file.endsWith('held-out/js-roman.json')) && guarded.some((file) => file.endsWith('harness/run.ts')) && guarded.some((file) => file.endsWith('pure/acceptance.ts')));
  const everything = [...self.values()];
  const absent = (needle: string, what: string): void => {
    assert.ok(needle.length >= 24, `${what} is long enough to be looked for`);
    assert.equal(everything.some((content) => content.includes(needle)), false, `${what} is not in /self`);
  };
  for (const file of guarded) absent(readFileSync(file, 'utf8'), file);

  const suite = loadSuite(repositorySuite(repository));
  const heldOut = suite.tasks.filter((task) => task.set === 'held-out');
  assert.ok(heldOut.length >= 4);
  for (const task of heldOut) {
    for (const prompt of task.statement.prompts) absent(prompt, `the prompt of held-out task ${task.statement.id}`);
    assert.equal(everything.some((content) => content.includes(`"${task.statement.id}"`) || content.includes(`${task.statement.id}.json`)), false, `held-out task ${task.statement.id} is not named in /self`);
  }
  // Graders are kept from the agent for every task, development ones too: a task it can read is not a grader it can read.
  for (const task of suite.tasks) {
    for (const made of task.graders) {
      if (made.kind === 'Program') absent(made.code, `the program of grader ${made.name} of ${task.statement.id}`);
      if (made.kind === 'ModelJudged') absent(made.criterion, `the criterion of grader ${made.name} of ${task.statement.id}`);
    }
  }
  for (const kase of suite.cases) absent(kase.title, `the title of regression case ${kase.id}`);

  // What the agent may read of the suite in the repository is the development statements, and they hold no grader.
  const dev = filesUnder(join(repository, 'packages/evals/evals/tasks'));
  assert.deepEqual([...new Set(dev.map((file) => file.slice(join(repository, 'packages/evals/evals/tasks').length + 1).split('/')[0]))], ['dev']);
  for (const file of dev) assert.equal(/"graders"|"exitCode"|"criterion"|"predicate"/.test(readFileSync(file, 'utf8')), false, `${file} holds no grader`);
});
