// What a configuration lets the agent do, for a person to read (30.7, Y2).
// The agent never asks before it acts (D50), so these grants are the whole of
// its reach outside the sandbox: each role's tools and path rules, what a role
// it may start is given (L4), where its requests may go, which secret goes
// where (by id, never by value or by the variable that holds it), and the
// bounds. `fwa policy` prints the report; `chat` and `serve` print the summary
// before they start.
//
// Both are pure functions of the parsed configuration: no clock, no host, no
// randomness, so the same file always gives the same text.

import { intersectPaths } from '@fwa/core';
import type { BindingScope, EgressBudget, EgressRule, HookFilter, MintedCredential, PathRule, RoleDefinition, RoleName, RulePath, Scope, SecretAttachment, SecretBinding } from '@fwa/core';
import type { Config } from './config.ts';

/** The tools that start another agent. A role that holds neither starts none. */
const SPAWN_TOOLS: readonly string[] = ['spawn', 'spawn_workflow', 'plan'];

/** Whatever any role's path rules say, these are never written (section 11). */
const NEVER_WRITTEN: readonly string[] = ['/self', '/tools', '/.agent'];

function usd(micro: number): string {
  const cents = Math.round(micro / 10_000);
  return `$${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`;
}

function bytes(count: number): string {
  if (count >= 1_000_000 && count % 1_000_000 === 0) return `${count / 1_000_000} MB`;
  if (count >= 1 << 30 && count % (1 << 30) === 0) return `${count / (1 << 30)} GiB`;
  if (count >= 1 << 20 && count % (1 << 20) === 0) return `${count / (1 << 20)} MiB`;
  if (count >= 1 << 10 && count % (1 << 10) === 0) return `${count / (1 << 10)} KiB`;
  return `${count} bytes`;
}

function duration(ms: number): string {
  if (ms >= 3_600_000 && ms % 3_600_000 === 0) return `${ms / 3_600_000} h`;
  if (ms >= 60_000 && ms % 60_000 === 0) return `${ms / 60_000} min`;
  if (ms >= 1_000 && ms % 1_000 === 0) return `${ms / 1_000} s`;
  return `${ms} ms`;
}

function quoted(names: readonly string[]): string {
  return names.map((name) => `"${name}"`).join(', ');
}

function describePath(path: RulePath): string {
  return path.kind === 'Exact' ? `${path.path} (this path only)` : `${path.prefix} and beneath`;
}

function describeRule(rule: EgressRule): string {
  return `${rule.methods.join(', ')} https://${rule.host}${describePath(rule.path)} (rule "${rule.id}")`;
}

function describeAttachment(attach: SecretAttachment): string {
  switch (attach.kind) {
    case 'Header':
      return `in the header ${attach.header}`;
    case 'HeaderAndFixed':
      return `in the header ${attach.header}, with ${attach.fixed.map((header) => header.name).join(', ')}`;
    case 'Basic':
      return `as the password of HTTP basic authentication for user "${attach.username}"`;
  }
}

function describeRequests(scope: BindingScope, hosts: readonly string[]): string {
  if (scope.kind === 'Every') return `requests to ${hosts.join(', ')}`;
  return `${scope.methods.join(', ')} requests to ${hosts.join(', ')} at ${scope.paths.map(describePath).join('; ')}`;
}

function describeCredential(credential: MintedCredential): string {
  switch (credential.kind) {
    case 'GitHubAppInstallation':
      return `an installation token of GitHub App ${credential.appId} for ${credential.repositories.join(', ')} (${credential.permissions.map((permission) => `${permission.name} ${permission.access}`).join(', ')})`;
    case 'OAuthClientCredentials':
      return `an OAuth token for client "${credential.clientId}"${credential.scopes.length === 0 ? '' : ` with scope ${credential.scopes.join(' ')}`}`;
    case 'ChatGptSignIn':
      return `an OpenAI API token billed to the ChatGPT plan signed in as client "${credential.clientId}"`;
  }
}

function describeBinding(config: Config, binding: SecretBinding): string {
  const credential = config.egress.credentials.find((candidate) => candidate.id === binding.secret);
  const what = credential === undefined ? `secret "${binding.secret}"` : `the token the proxy mints for credential "${binding.secret}", ${describeCredential(credential)},`;
  return `${what} is attached by the egress proxy to ${describeRequests(binding.requests, binding.hosts)}, ${describeAttachment(binding.attach)}`;
}

/** The tokens handed out to `role` (24.3). */
function handedOutTo(config: Config, role: RoleName): readonly string[] {
  return config.egress.credentials.flatMap((credential) =>
    credential.handOut.kind === 'ToRoles' && credential.handOut.roles.includes(role) ? [`    the token of credential "${credential.id}" is handed out to it with credential_token, with at most an hour to live`] : [],
  );
}

function describeBudget(budget: EgressBudget): string {
  return `${budget.requests} requests, ${bytes(budget.bytes)}, ${usd(budget.spend)}`;
}

function describePaths(paths: readonly PathRule[]): string {
  return paths.length === 0 ? 'none' : paths.map((rule) => `${rule.prefix} ${rule.access === 'ReadWrite' ? 'read and write' : 'read'}`).join('; ');
}

function describeScope<T extends string>(scope: Scope<T>, what: string): string {
  return scope.kind === 'Any' ? `any ${what}` : `${what} ${scope.values.join(', ')}`;
}

function describeFilter(filter: HookFilter): string {
  return `${describeScope(filter.tools, 'tool')}; ${describeScope(filter.roles, 'role')}; ${describeScope(filter.hosts, 'host')}`;
}

function rulesFor(config: Config, role: RoleName): readonly EgressRule[] {
  return config.egress.rules.filter((rule) => rule.roles.includes(role));
}

function bindingsFor(config: Config, role: RoleName): readonly SecretBinding[] {
  return config.egress.bindings.filter((binding) => binding.roles.includes(role));
}

function roleBudget(config: Config, role: RoleName): string {
  const own = config.egress.budgets.perRole.find((entry) => entry.role === role);
  return own === undefined ? 'none of its own; the session\'s applies' : describeBudget(own.budget);
}

function mayStart(role: RoleDefinition): boolean {
  return role.tools.some((tool) => SPAWN_TOOLS.includes(tool));
}

/** What `parent` may start another role with (L4): that role's tools and paths narrowed to its own. */
function childLines(config: Config, parent: RoleDefinition): readonly string[] {
  if (!mayStart(parent)) return ['  starts no other agent: it holds none of spawn, spawn_workflow and plan'];
  const lines = [`  may start, with ${parent.tools.filter((tool) => SPAWN_TOOLS.includes(tool)).join(' and ')} (each child holds no more than this role and its own; a brief can only narrow it further):`];
  for (const child of config.roles) {
    const tools = child.tools.filter((tool) => parent.tools.includes(tool));
    if (tools.length === 0) {
      lines.push(`    "${child.name}": no tools; it sends only its model calls`);
      continue;
    }
    const egress = rulesFor(config, child.name);
    lines.push(`    "${child.name}": tools ${tools.join(', ')}`);
    lines.push(`      paths: ${describePaths(intersectPaths(parent.paths, child.paths))}`);
    lines.push(`      requests leave as "${child.name}": ${egress.length === 0 ? 'no egress rule names it' : `${egress.length} rule${egress.length === 1 ? '' : 's'}, each also allowed to "${parent.name}"`}`);
  }
  return lines;
}

function roleLines(config: Config, role: RoleDefinition): readonly string[] {
  const rules = rulesFor(config, role.name);
  const bindings = bindingsFor(config, role.name);
  const lines = [
    `Role "${role.name}" (${role.tier} tier, ${role.model.provider} ${role.model.model})${role.name === config.rootRole ? ', the root role' : ''}${role.name === config.acceptanceJudge.role ? ', the acceptance judge' : ''}`,
    `  tools (${role.tools.length}): ${role.tools.length === 0 ? 'none' : role.tools.join(', ')}`,
    `  paths: ${describePaths(role.paths)}`,
    `  egress: ${rules.length === 0 ? 'no request may leave as this role, its model calls included' : ''}`,
    ...rules.map((rule) => `    ${describeRule(rule)}`),
    `  secrets: ${bindings.length === 0 ? 'none' : ''}`,
    ...bindings.map((binding) => `    ${describeBinding(config, binding)}`),
    ...handedOutTo(config, role.name),
    `  egress budget: ${roleBudget(config, role.name)}`,
    ...childLines(config, role),
  ];
  return lines.map((line) => line.trimEnd());
}

/** Roles that no agent runs as: requests the session makes for itself (filing records, the repository, decisions, MCP tool lists). */
function identities(config: Config): readonly RoleName[] {
  const catalogue = config.roles.map((role) => role.name);
  const named: RoleName[] = [];
  for (const role of [...config.egress.rules.flatMap((rule) => rule.roles), ...config.egress.bindings.flatMap((binding) => binding.roles)]) {
    if (!catalogue.includes(role) && !named.includes(role)) named.push(role);
  }
  return named;
}

function identityLines(config: Config, role: RoleName): readonly string[] {
  const rules = rulesFor(config, role);
  const bindings = bindingsFor(config, role);
  return [
    `Egress identity "${role}" (no agent runs as it; the session's own requests are made as it)`,
    ...rules.map((rule) => `    ${describeRule(rule)}`),
    ...bindings.map((binding) => `    ${describeBinding(config, binding)}`),
    `  egress budget: ${roleBudget(config, role)}`,
  ];
}

function boundLines(config: Config): readonly string[] {
  const b = config.bounds;
  return [
    `  model turns: ${b.modelTurnsPerUserTurn} per user turn, ${b.modelTurnsPerSession} per session; tool calls: ${b.toolCallsPerModelTurn} per model turn`,
    `  wall time: ${duration(b.wallMsPerUserTurn)} per user turn, ${duration(b.wallMsPerSession)} per session`,
    `  tokens: ${b.tokensPerSession} per session; spend: ${usd(b.spendPerSession)} per session`,
    `  spawns: ${b.spawnsPerAgent} per agent, ${b.spawnDepth} deep; denied stops: ${b.stopDenialsPerUserTurn} per user turn; denied tool calls: ${b.toolDenialsPerUserTurn} per user turn`,
    `  one program: ${duration(config.processLimits.wallMs)} wall time, ${bytes(config.processLimits.memoryBytes)} of memory, ${bytes(config.processLimits.outputBytes)} of output`,
    `  egress, the whole session: ${describeBudget(config.egress.budgets.perSession)}; at most ${config.egress.maxRedirects} redirects and ${bytes(config.egress.maxResponseBytes)} per response`,
  ];
}

/** What `project.protectedPaths` protects (30.1), and in `propose` mode what the agent may change of its own repository (18.4). */
function protectionLines(config: Config): readonly string[] {
  const paths = config.project.protectedPaths;
  const lines: string[] =
    paths.length === 0
      ? [`  protected paths of the project: none; nothing under ${config.workingDirectory} is protected but what project.protectedPaths lists`]
      : [`  protected paths of the project (project.protectedPaths, relative to ${config.workingDirectory}, matched in any letter case; nothing else is protected):`];
  for (const entry of paths) {
    const who = entry.roles.kind === 'All' ? 'every role' : `${quoted(entry.roles.names)} and the agents they start`;
    lines.push(
      entry.effect === 'Hidden'
        ? `    "${entry.pattern}": hidden: \`fwa import\` leaves it out and \`fwa export\` never touches it`
        : `    "${entry.pattern}": read-only for ${who}: no tool or program they run may write, rename, remove or chmod it`,
    );
  }
  if (config.selfImprovement.mode === 'propose') {
    lines.push(
      `  its own repository, checked out under ${config.selfImprovement.repository.checkout} (18.4): it may change only what the agent-writable list covers and the protected-path list does not; anything else is read-only, and it suggests a change there as a diff with record_improvement`,
    );
  }
  return lines;
}

function hookLines(config: Config): readonly string[] {
  if (config.hooks.length === 0) return ['  hooks: none'];
  return ['  hooks (each may deny what it is shown; none may allow what the rules deny):', ...config.hooks.map((hook) => `    "${hook.name}" (${hook.kind === 'Program' ? 'a sealed function' : 'a question to the decision service'}) at ${hook.points.join(', ')}; ${describeFilter(hook.filter)}`)];
}

/**
 * Every grant of the configuration, role by role, as lines of text (30.7).
 * Secrets appear by id: neither a value nor the variable that holds one is in it.
 */
export function policyReport(config: Config): readonly string[] {
  const lines: string[] = [
    'What this configuration lets the agent do.',
    'The agent never asks before it acts (D50): inside the sandbox everything a role\'s tools allow runs, and outside it',
    'the agent reaches exactly what is listed here. Every request leaves through the egress proxy, which alone holds secrets.',
    '',
    'Session',
    `  root role: "${config.rootRole}"; acceptance judge: "${config.acceptanceJudge.role}"`,
    `  shell tool: ${config.shell}; self-improvement: ${config.selfImprovement.mode}; decision services: ${config.decisions.kind === 'On' ? config.decisions.services.map((service) => `"${service.name}" (${service.model}, asked as "${service.role}")`).join(', ') : 'off'}`,
    `  never written by any role, whatever its paths say: ${NEVER_WRITTEN.join(', ')}`,
    `  MCP servers: ${config.extensions.mcp.servers.length === 0 ? 'none' : quoted(config.extensions.mcp.servers.map((server) => `${server.name} at ${server.url.host}`))}`,
    ...protectionLines(config),
    ...boundLines(config),
    ...hookLines(config),
  ];
  for (const role of config.roles) lines.push('', ...roleLines(config, role));
  for (const role of identities(config)) lines.push('', ...identityLines(config, role));
  return lines;
}

/**
 * What the root role may do, in a few lines: what `chat` and `serve` print
 * before they start, so that whoever runs the agent sees its reach first.
 */
export function policySummary(config: Config): readonly string[] {
  const root = config.roles.find((role) => role.name === config.rootRole);
  // `parseConfig` refuses a configuration whose root role is not in the catalogue.
  if (root === undefined) throw new Error(`rootRole "${config.rootRole}" is not in the role catalogue`);
  const hosts: string[] = [];
  for (const rule of rulesFor(config, root.name)) if (!hosts.includes(rule.host)) hosts.push(rule.host);
  const secrets = bindingsFor(config, root.name).map((binding) => `${binding.secret} to ${binding.hosts.join(', ')}`);
  const children = mayStart(root) ? config.roles.filter((role) => role.tools.some((tool) => root.tools.includes(tool))).map((role) => role.name) : [];
  return [
    `# runs without asking (D50) as role "${root.name}": ${root.tools.length} tools; paths ${describePaths(root.paths)}`,
    `# requests may go to: ${hosts.length === 0 ? 'nowhere but its model' : hosts.join(', ')}; secrets: ${secrets.length === 0 ? 'none' : secrets.join('; ')}`,
    `# may start: ${children.length === 0 ? 'no other agent' : quoted(children)}; spend at most ${usd(config.bounds.spendPerSession)} and ${duration(config.bounds.wallMsPerUserTurn)} per user turn`,
    '# `fwa policy --config <file>` prints every role\'s grants',
  ];
}
