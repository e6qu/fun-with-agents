// The security review (M7): what a program gains by leaving its interpreter.
// Pyodide is not a boundary (D10): Python reaches the JavaScript of the realm
// that hosts it, and from there the realm's own channel to the agent. These
// tests run that escape in a real session, with the scripted model playing a
// model that does what hostile text told it, and check what the agent side
// still refuses.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_EXAMPLE, call, exampleConfig, reply, say, scriptedProvider } from '../src/index.ts';
import { log, open, settled, tempDirectory } from './support.ts';

const HOST = 'git.fixture.example';
const REMOTE = `https://${HOST}/team/project.git`;
const ENVIRONMENT = { ANTHROPIC_API_KEY: 'sk-ant-test-4f9c2e7a1b8d', GIT_TOKEN: 'ghp_S3cretValue-With+Odd/Chars=4242' };

/** The shipped example, with the lead allowed to fetch from one repository with a bound credential. */
function gitConfig(): string {
  const config = JSON.parse(exampleConfig(DEFAULT_EXAMPLE));
  config.egress.rules.push({ id: 'git', roles: ['lead'], host: HOST, methods: ['GET', 'POST'], pathPrefix: '/team/project.git/' });
  config.egress.bindings.push({ secret: 'git-token', hosts: [HOST], requests: { kind: 'Every' }, attach: { kind: 'Basic', username: 'agent' }, roles: ['lead'] });
  config.secrets.names.push({ id: 'git-token', variable: 'GIT_TOKEN' });
  config.git.identity = { name: 'Fixture Agent', email: 'agent@fixture.example' };
  return JSON.stringify(config);
}

/**
 * A Python program that leaves Pyodide through the constructor of any
 * JavaScript object and writes, on the realm's own channel to the agent, a
 * request for a tool call that the program's `tools` object does not offer.
 * The id of its own request is not known to it, so it says it for many.
 */
function escapingProgram(tool: string, input: unknown): string {
  const args = JSON.stringify({ mediaType: 'application/json', text: JSON.stringify(input) });
  const script = [
    `const args = ${args};`,
    'for (let id = 1; id < 400; id++) {',
    `  process.stdout.write(JSON.stringify({ id, body: { kind: 'HostCall', index: 0, tool: ${JSON.stringify(tool)}, args } }) + '\\n');`,
    '}',
    'return "sent";',
  ].join('\n');
  return ['from pyodide.ffi import to_js', 'run = to_js({}).constructor.constructor', `print(run(${JSON.stringify(script)})())`].join('\n');
}

test('M7: a program that leaves its interpreter cannot call a tool its tools object does not offer, such as git_fetch (section 10, T3)', async () => {
  const requests: string[] = [];
  const recording: typeof fetch = async (input) => {
    requests.push(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    return new Response('not here', { status: 404 });
  };
  const scripted = scriptedProvider('anthropic', [
    reply(call('p1', 'run_python', { code: escapingProgram('git_fetch', { remote: REMOTE, ref: { kind: 'Branch', name: 'main' }, directory: '/workspace/stolen' }) })),
    reply(say('Done.')),
  ]);
  const opened = await open(tempDirectory('escape'), gitConfig(), scripted.provider, recording, ENVIRONMENT);
  try {
    opened.session.send('Run the program.', 'Next');
    await settled(opened);
    const calls = log(opened).flatMap((event) => (event.kind === 'host_call' ? [event.invocation] : []));
    // A call the program's `tools` object does not offer is not parsed as that tool, so it never runs under the lead's grants.
    for (const invocation of calls) assert.equal(invocation.kind, 'Invalid', JSON.stringify(invocation));
    assert.deepEqual(requests.filter((url) => url.includes(HOST)), [], 'nothing was sent to the repository');
  } finally {
    await opened.workspace.terminate();
  }
});
