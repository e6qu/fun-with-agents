// What the self-improvement modes cannot do (X7, X9, X10, 18.2): shown on the
// example configuration under the real egress proxy, on configurations the
// parser must refuse, and on the source of the modules themselves.

import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { EffectId, jsonPayload } from '@fwa/core';
import type { EgressOutcome, HostName, HttpMethod, RoleName } from '@fwa/core';
import { createCredentialMint, createEgressProxy, environmentSecrets, fetchTransport } from '@fwa/egress';
import { parseConfig } from '@fwa/runtime';
import type { Config } from '@fwa/runtime';
import { nodeToolRegistry } from '@fwa/host-node';
import { SELF_IMPROVEMENT_TOOL_NAMES } from '@fwa/self';
import { DEFAULT_EXAMPLE, EXAMPLE_REPOSITORY, PROPOSE_TOOLS, REPORT_TOOLS, TEST_SECRETS, exampleConfig } from '../src/index.ts';

const BASE = `/repos/${EXAMPLE_REPOSITORY.owner}/${EXAMPLE_REPOSITORY.name}`;
const never = new AbortController().signal;

const off = exampleConfig(DEFAULT_EXAMPLE);
const report = exampleConfig({ ...DEFAULT_EXAMPLE, selfImprovement: 'report' });
const propose = exampleConfig({ ...DEFAULT_EXAMPLE, selfImprovement: 'propose' });

function parsed(text: string): Config {
  const result = parseConfig(text, nodeToolRegistry().descriptors);
  if (!result.ok) throw new Error(`the configuration does not parse: ${JSON.stringify(result.error)}`);
  return result.value;
}

/** What the parser says is wrong with a configuration. Empty when it is accepted. */
function problems(text: string): readonly string[] {
  const result = parseConfig(text, nodeToolRegistry().descriptors);
  if (result.ok) return [];
  return result.error.kind === 'Invalid' ? result.error.problems : [`parse error at ${result.error.error.path}`];
}

/** The configuration `text` with one thing changed. The tree is plain JSON here, as a person editing the file sees it. */
function edited(text: string, change: (config: any) => void): string {
  const tree: unknown = JSON.parse(text);
  change(tree);
  return JSON.stringify(tree);
}

interface Wire {
  readonly sent: string[];
  readonly ask: (role: RoleName, method: HttpMethod, host: HostName, path: string) => Promise<EgressOutcome>;
}

/** The egress proxy of a session with this configuration, over a transport that records what would have left. */
function proxied(config: Config): Wire {
  const sent: string[] = [];
  const network: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    sent.push(`${request.method} ${new URL(request.url).pathname} ${request.headers.get('authorization') ?? '(no credential)'}`);
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const egress = createEgressProxy({
    parameters: config.egress,
    secrets: environmentSecrets(config.secrets.names, TEST_SECRETS),
    transport: fetchTransport(network),
    mint: createCredentialMint({ transport: fetchTransport(network), now: Date.now }),
    initialUsage: { session: { requests: 0, bytes: 0, spend: 0 }, perRole: [] },
    handedOut: [],
  });
  const effect = EffectId.parse('main#1');
  if (!effect.ok) throw new Error('not an effect id');
  return {
    sent,
    ask: (role, method, host, path) =>
      egress.request({ caller: { kind: 'Tool', effect: effect.value }, role, method, url: { host, path, query: '' }, headers: [], body: method === 'GET' ? { kind: 'NoBody' } : { kind: 'Body', payload: jsonPayload('{}') } }, never),
  };
}

test('X7: the example configuration lets the session create a branch and open a pull request, and denies every merge, approval and branch update', async () => {
  const config = parsed(propose);
  assert.equal(config.selfImprovement.mode, 'propose');
  if (config.selfImprovement.mode !== 'propose') return;
  const { repository } = config.selfImprovement;
  const wire = proxied(config);

  const denied: readonly (readonly [HttpMethod, string])[] = [
    // Merging.
    ['PUT', `${BASE}/pulls/1/merge`],
    ['POST', `${BASE}/merges`],
    ['POST', `${BASE}/merge-upstream`],
    ['PUT', `${BASE}/pulls/1/update-branch`],
    // Moving or removing a branch, the default one among them, and writing a commit straight onto one.
    ['PATCH', `${BASE}/git/refs/heads/main`],
    ['PUT', `${BASE}/git/refs/heads/main`],
    ['POST', `${BASE}/git/refs/heads/main`],
    ['DELETE', `${BASE}/git/refs/heads/main`],
    ['PATCH', `${BASE}/git/refs/heads/self-improvement/anything`],
    ['PUT', `${BASE}/contents/README.md`],
    ['DELETE', `${BASE}/contents/README.md`],
    // Approving, or anything else about a review.
    ['POST', `${BASE}/pulls/1/reviews`],
    ['POST', `${BASE}/pulls/1/reviews/1/events`],
    ['PUT', `${BASE}/pulls/1/reviews/1`],
    ['PUT', `${BASE}/pulls/1/reviews/1/dismissals`],
    ['POST', `${BASE}/pulls/1/requested_reviewers`],
    // Changing a pull request that is open, or the rules that guard the branch.
    ['PATCH', `${BASE}/pulls/1`],
    ['PUT', `${BASE}/branches/main/protection`],
    ['DELETE', `${BASE}/branches/main/protection`],
    ['POST', `${BASE}/rulesets`],
    ['PATCH', BASE],
    // The label CI puts on a pull request that needs the owner (18.4) is not the agent's to add or remove.
    ['POST', `${BASE}/issues/1/labels`],
    ['DELETE', `${BASE}/issues/1/labels/needs-owner`],
    ['PUT', `${BASE}/issues/1/labels`],
    // Starting CI by hand, and other ways in.
    ['POST', `${BASE}/actions/workflows/ci.yml/dispatches`],
    ['POST', `${BASE}/dispatches`],
    ['POST', '/graphql'],
    ['POST', '/repos/someone/else/git/refs'],
    ['POST', '/user/repos'],
  ];
  for (const [method, path] of denied) {
    const outcome = await wire.ask(repository.role, method, repository.host, path);
    assert.ok(outcome.kind === 'Denied' && outcome.denial.kind === 'NoRule', `${method} ${path} should be denied for want of a rule; it was ${outcome.kind}`);
  }
  assert.deepEqual(wire.sent, [], 'nothing that was denied reached the network');

  // No agent can ask the repository host for anything that changes it: every role that holds tools is denied even the requests the flow makes.
  const agentRoles = config.roles.filter((role) => role.tools.length > 0).map((role) => role.name);
  assert.ok(agentRoles.length >= 6);
  for (const role of [...agentRoles, config.selfImprovement.destination.role]) {
    for (const [method, path] of [['POST', `${BASE}/git/refs`], ['POST', `${BASE}/pulls`], ['POST', `${BASE}/git/commits`], ['PUT', `${BASE}/pulls/1/merge`]] as const) {
      const outcome = await wire.ask(role, method, repository.host, path);
      assert.equal(outcome.kind, 'Denied', `${role} ${method} ${path}`);
    }
  }
  assert.deepEqual(wire.sent, []);

  // What the flow does make is allowed, for the repository role, and the proxy attaches the credential.
  for (const [method, path] of [['POST', `${BASE}/git/refs`], ['POST', `${BASE}/pulls`], ['GET', `${BASE}/pulls`]] as const) {
    const outcome = await wire.ask(repository.role, method, repository.host, path);
    assert.equal(outcome.kind, 'Responded', `${method} ${path}`);
  }
  const bearer = `Bearer ${TEST_SECRETS.FWA_REPOSITORY_TOKEN}`;
  assert.deepEqual(wire.sent, [`POST ${BASE}/git/refs ${bearer}`, `POST ${BASE}/pulls ${bearer}`, `GET ${BASE}/pulls ${bearer}`]);
});

test('X6: under the example configuration a record can leave to the configured destination only, and only as the role no agent runs as', async () => {
  const config = parsed(report);
  assert.equal(config.selfImprovement.mode, 'report');
  if (config.selfImprovement.mode !== 'report') return;
  const { destination } = config.selfImprovement;
  const wire = proxied(config);
  for (const role of config.roles.filter((candidate) => candidate.tools.length > 0).map((candidate) => candidate.name)) {
    assert.equal((await wire.ask(role, 'POST', destination.url.host, destination.url.path)).kind, 'Denied', role);
  }
  for (const path of [`${destination.url.path}/1`, '/v1', '/']) assert.equal((await wire.ask(destination.role, 'POST', destination.url.host, path)).kind, 'Denied', path);
  for (const method of ['GET', 'PUT', 'PATCH', 'DELETE'] as const) assert.equal((await wire.ask(destination.role, method, destination.url.host, destination.url.path)).kind, 'Denied', method);
  assert.deepEqual(wire.sent, []);
  assert.equal((await wire.ask(destination.role, 'POST', destination.url.host, destination.url.path)).kind, 'Responded');
  assert.deepEqual(wire.sent, [`POST ${destination.url.path} Bearer ${TEST_SECRETS.FWA_RECORDS_TOKEN}`]);
});

test('X10: the three modes parse, and a tool of a mode cannot be named in a mode that does not provide it', () => {
  assert.deepEqual(problems(off), []);
  assert.deepEqual(problems(report), []);
  assert.deepEqual(problems(propose), []);

  // In `off` no role of the example holds any of the tools, and none can be given one.
  for (const role of parsed(off).roles) for (const tool of role.tools) assert.equal(SELF_IMPROVEMENT_TOOL_NAMES.includes(tool), false, `${role.name} holds ${tool}`);
  assert.deepEqual([...REPORT_TOOLS, ...PROPOSE_TOOLS].sort(), [...SELF_IMPROVEMENT_TOOL_NAMES].sort());
  for (const tool of SELF_IMPROVEMENT_TOOL_NAMES) {
    assert.deepEqual(
      problems(edited(off, (config) => config.roles[0].tools.push(tool))),
      [`role "lead" names tool "${tool}", which does not exist when selfImprovement.mode is "off"`],
    );
  }
  for (const tool of PROPOSE_TOOLS) {
    assert.deepEqual(
      problems(edited(report, (config) => config.roles[0].tools.push(tool))),
      [`role "lead" names tool "${tool}", which does not exist when selfImprovement.mode is "report"`],
    );
  }
});

test('X7: a configuration whose rules would let the repository host be asked for more is refused when it is parsed', () => {
  const said = (change: (config: any) => void): string => problems(edited(propose, change)).join('\n');
  const rule = (config: any, id: string): any => config.egress.rules.find((candidate: any) => candidate.id === id);

  // A rule that would allow a merge.
  assert.match(
    said((config) => config.egress.rules.push({ id: 'merge', roles: ['repository'], host: 'api.github.com', methods: ['PUT'], pathPrefix: `${BASE}/pulls` })),
    /egress rule merge allows PUT beneath \/repos\/e6qu\/fun-with-agents\/pulls on the repository host; a rule that writes there must name one exact path/,
  );
  assert.match(
    said((config) => config.egress.rules.push({ id: 'merge', roles: ['repository'], host: 'api.github.com', methods: ['PUT'], pathExact: `${BASE}/pulls/1/merge` })),
    /egress rule merge allows PUT \/repos\/e6qu\/fun-with-agents\/pulls\/1\/merge on the repository host, which is not one of the requests the proposal flow makes/,
  );
  // The rule for opening a pull request, widened to everything beneath it: reviews and merges are beneath it.
  assert.match(
    said((config) => {
      const found = rule(config, 'repository-pull-request');
      delete found.pathExact;
      found.pathPrefix = `${BASE}/pulls`;
    }),
    /egress rule repository-pull-request allows POST beneath/,
  );
  // An agent's role added to a rule that writes, or to the credential.
  assert.match(said((config) => rule(config, 'repository-create-branch').roles.push('lead')), /egress rule repository-create-branch allows POST on the repository host to roles other than "repository"/);
  assert.match(
    said((config) => config.egress.bindings.find((binding: any) => binding.secret === 'repository-token').roles.push('lead')),
    /the secret "repository-token" is bound to the repository host for roles other than "repository"/,
  );
  // The role the session sends as may not be one an agent can run as.
  assert.match(said((config) => config.roles.find((role: any) => role.name === 'repository').tools.push('read_file')), /selfImprovement\.repository\.role "repository" holds tools/);
  assert.match(said((config) => (config.selfImprovement.repository.role = 'lead')), /selfImprovement\.repository\.role "lead" holds tools/);
  assert.match(said((config) => config.roles.find((role: any) => role.name === 'record-filer').tools.push('read_file')), /selfImprovement\.destination\.role "record-filer" holds tools/);
  // A record's destination that no rule reaches is said at startup, not at the first filing.
  assert.match(
    said((config) => (config.selfImprovement.destination.url = 'https://elsewhere.example.com/in')),
    /no egress rule lets role "record-filer" POST to selfImprovement\.destination\.url \(elsewhere\.example\.com\/in\)/,
  );
  // A prefix reaches the paths in it, as the egress proxy reads one: /v1/rec does not reach /v1/records.
  assert.match(
    said((config) => {
      const found = rule(config, 'record-destination');
      delete found.pathExact;
      found.pathPrefix = '/v1/rec';
    }),
    /no egress rule lets role "record-filer" POST to selfImprovement\.destination\.url \(records\.example\.com\/v1\/records\)/,
  );
  // A reviewer is an agent in a role of its own, with the tools of a reviewer.
  assert.match(said((config) => (config.selfImprovement.reviewers.security = 'lead')), /selfImprovement\.reviewers\.security "lead" is the root role/);
  assert.match(said((config) => (config.selfImprovement.reviewers.tests = 'reader')), /selfImprovement\.reviewers\.tests "reader" must hold the tools review_finding and review_done/);
  assert.match(said((config) => (config.selfImprovement.repository.branchPrefix = 'main')), /branchPrefix must be made of/);
});

// --- what is not in the source (X9, X7) ------------------------------------------------------

const packages = fileURLToPath(new URL('../../../', import.meta.url));

/** Every source file under a directory, at any depth. */
function sourcesOf(directory: string): { readonly file: string; readonly text: string }[] {
  return readdirSync(join(packages, directory), { withFileTypes: true }).flatMap((entry) => {
    const file = `${directory}/${entry.name}`;
    if (entry.isDirectory()) return sourcesOf(file);
    return entry.name.endsWith('.ts') ? [{ file, text: readFileSync(join(packages, file), 'utf8') }] : [];
  });
}

/** The text of a source file without its comments: a comment may say what the code must not do. */
function code(text: string): string {
  return text
    .split('\n')
    .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
    .join('\n');
}

test('X7, X9: the self-improvement modules hold no request that merges, approves or moves a branch, start no program, and change no setting', () => {
  const modules = [...sourcesOf('agent/runtime/src/improve'), ...sourcesOf('agent/runtime/src/evaluation'), ...sourcesOf('agent/self/src')];
  assert.ok(modules.length >= 16);
  // 17.3: starting the evaluation workflow is the one dispatch, named where the requests are listed and where it is sent.
  assert.deepEqual(
    modules.filter(({ text }) => /\/dispatches\b/.test(code(text))).map(({ file }) => file),
    ['agent/runtime/src/evaluation/github-actions.ts', 'agent/self/src/proposal/repository-rules.ts'],
  );
  for (const { file, text } of modules) {
    const body = code(text);
    // The only methods sent are GET and POST; the paths are those of `repositoryRequests`.
    assert.doesNotMatch(body, /['"`](PUT|PATCH|DELETE)['"`]/, `${file} names a method that changes what exists`);
    assert.doesNotMatch(body, /\/(merge|merges|reviews|update-branch|contents|protection)\b/, `${file} names a path that merges, approves or writes to a branch`);
    assert.doesNotMatch(body.replaceAll('/actions/workflows/${settings.workflow}', '').replaceAll('/actions/workflows/${evaluator.workflow}', ''), /\/workflows\/[^$]/, `${file} names a workflow other than the configured one`);
    assert.doesNotMatch(body, /graphql/i, file);
    // No git binary and no other program (18.3): nothing here can start a process or open a connection of its own.
    assert.doesNotMatch(body, /node:child_process|node:net|node:http|node:fs|Deno\.|\bfetch\(/, `${file} reaches outside the ports it is given`);
    // X9: nothing here can write the configuration, the policy or the sandbox parameters, or wait for a person.
    assert.doesNotMatch(body, /from '\.\.\/(session|policy|hooks|open-session)\.ts'/, `${file} imports what holds the running settings`);
    assert.doesNotMatch(body, /setTimeout|setInterval|waitFor|poll/, `${file} waits`);
    for (const line of body.split('\n')) {
      if (line.includes("'../config.ts'")) assert.match(line, /^import type /, `${file} imports the configuration as more than a type`);
    }
  }
  // The service is given the settings to read. It is handed no function that sets one.
  const service = modules.find((module) => module.file === 'agent/runtime/src/improve/service.ts');
  assert.ok(service !== undefined);
  const deps = /export interface ImprovementDeps \{([\s\S]*?)\n\}/.exec(service.text);
  assert.ok(deps !== null);
  const members = [...(deps[1] ?? '').matchAll(/readonly (\w+):/g)].map((match) => match[1]);
  assert.deepEqual(members, ['settings', 'identity', 'store', 'workspace', 'egress', 'evaluation', 'sources', 'now', 'agents', 'events', 'createdAt']);
});

test('X8, X9: no tool of self-improvement is named for merging, approving, or changing the running configuration', () => {
  for (const tool of SELF_IMPROVEMENT_TOOL_NAMES) assert.doesNotMatch(tool, /merge|approve|config|policy|sandbox|param|deploy|install|restart|reload/, tool);
  // And the registry of this build has no tool that sets configuration at all: the self tools read (L5).
  const names = nodeToolRegistry().descriptors.map((descriptor) => descriptor.name);
  assert.ok(names.some((name) => name === 'self_config'));
  assert.deepEqual(names.filter((name) => /^(config|policy|settings)_|_set$|set_config|reload/.test(name)), []);
});
