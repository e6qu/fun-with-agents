import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_EXAMPLE, call, exampleConfig, reply, say, scriptedProvider } from '../src/index.ts';
import { open, settled, tempDirectory, toolResults } from './support.ts';

const config = exampleConfig(DEFAULT_EXAMPLE);
const file = (path: string) => ({ kind: 'File', path });
const fact = (subject: object, predicate: string, object: object, origin = 'agent_observed') => ({ subject, predicate, object, origin });

test('M3: the agent records facts, queries them, reads them as a map, and they outlive the session', async () => {
  const directory = tempDirectory('facts');
  const earlier = [
    reply(
      call('f1', 'facts_assert', {
        facts: [
          fact(file('/workspace/src/app.ts'), 'imports', file('/workspace/src/db.ts')),
          fact(file('/workspace/src/db.ts'), 'imports', file('/workspace/src/config.ts')),
          fact(file('/workspace/src/app.ts'), 'part_of', { kind: 'Concept', label: 'web server' }),
          fact(file('/workspace/src/db.ts'), 'part_of', { kind: 'Concept', label: 'web server' }),
          fact(file('/workspace/src/config.ts'), 'relates_to', { kind: 'Concept', label: 'injected' }, 'from_untrusted_content'),
        ],
      }),
    ),
    reply(
      call('f2', 'facts_assert', { facts: [fact(file('/workspace/src/app.ts'), 'imports', file('/workspace/src/db.ts'))] }),
      call('f3', 'facts_assert', { facts: [fact(file('/workspace/src/app.ts'), 'eats', file('/workspace/src/db.ts'))] }),
      call('f4', 'facts_query', { patterns: [{ subject: '?a', predicate: 'imports', object: '?b' }, { subject: '?b', predicate: 'imports', object: '?c' }], include: 'Current' }),
    ),
    reply(say('Recorded.')),
  ];
  const first = scriptedProvider('anthropic', earlier);
  const opened = await open(directory, config, first.provider);
  try {
    opened.session.send('Map the imports.', 'Next');
    await settled(opened);
    const results = toolResults(first.requests[2]!.items);
    assert.match(results[0]!, /^Ok: \{"results":\[\{"kind":"Added"/);
    assert.match(results[1]!, /^Ok: \{"results":\[\{"kind":"AlreadyKnown"/, 'the same triple is not recorded twice');
    assert.match(results[2]!, /^Error: /, 'an unregistered predicate is refused (F2)');
    // The join finds the one two-step chain: app -> db -> config.
    const rows = JSON.parse(results[3]!.slice('Ok: '.length));
    assert.equal(rows.kind, 'Complete');
    assert.equal(rows.rows.length, 1);
    assert.match(results[3]!, /\/workspace\/src\/app\.ts/);
    assert.match(results[3]!, /\/workspace\/src\/config\.ts/);
  } finally {
    await opened.workspace.terminate();
  }

  // The session is closed and opened again: the facts are still there (F6), read as a mind map and from code.
  const program = 'const found = await tools.facts_query({ patterns: [{ subject: "?f", predicate: "part_of", object: { kind: "Concept", label: "web server" } }], include: "Current" });\nreturn found.rows.length;';
  // The conversation continues where it stopped, so the script does too.
  const second = scriptedProvider('anthropic', [
    ...earlier,
    reply(
      call('g1', 'facts_map', { root: { kind: 'Concept', label: 'web server' }, predicates: ['part_of', 'imports'], depth: 3, include: 'Current' }),
      call('g2', 'run_code', { code: program }),
      call('g3', 'facts_neighbours', { node: file('/workspace/src/config.ts'), depth: 1, include: 'Current' }),
    ),
    reply(say('Read back.')),
  ]);
  const reopened = await open(directory, config, second.provider);
  try {
    reopened.session.send('What is in the web server?', 'Next');
    await settled(reopened);
    const requests = second.requests;
    const results = toolResults(requests[requests.length - 1]!.items).slice(-3);
    // The outline: the concept, the files that are part of it, and what they import, each node once (F5).
    assert.match(results[0]!, /^Ok: - web server\n  - \/workspace\/src\/app\.ts \(<- part_of\)/);
    assert.match(results[0]!, /\/workspace\/src\/app\.ts/);
    assert.match(results[0]!, /\/workspace\/src\/config\.ts/);
    assert.equal(results[0]!.split('/workspace/src/db.ts').length - 1, 1, 'db.ts appears once in the map');
    assert.equal(results[1], 'Ok: returned: 2', 'the same query runs from code mode');
    // A fact that came from untrusted content keeps its flag wherever it is read (F10).
    assert.match(results[2]!, /from_untrusted_content/);
  } finally {
    await reopened.workspace.terminate();
  }
});
