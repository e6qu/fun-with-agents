// The configuration of decision models (section 27): the services, the two
// kinds of hook, and whether a judged check is put to a decision model first.
// Every setting is required. What is checked here is what keeps a decision
// from being more than it is: each service is reached by a role that holds no
// tools, at one exact path, and a "yes" can only deny or add context.

import { DECISION_HOOK_POINTS, HOOK_POINTS, decisionEffectAt, yesNoThresholdsProblem } from '@fwa/core';
import type {
  Count,
  DecideFirst,
  DecisionHookEffect,
  DecisionHookSpec,
  DecisionServiceName,
  DecisionPricing,
  HookFilter,
  HookName,
  HookPoint,
  HostName,
  HttpsUrl,
  NonEmptyArray,
  RoleName,
  YesNoThresholds,
} from '@fwa/core';
import { fields, nonEmptyList, oneOf, string, tagged, wire } from '@fwa/codec';
import type { Codec } from '@fwa/codec';
import type { Config } from './config.ts';
import { commandTimeout } from './hooks-config.ts';
import type { CommandHookConfig } from './hooks-config.ts';

/** The path of the one request a decision service is sent, under the base URL's path. */
export const SYSTEM_ONE_PATH = '/v1/systemone';

export interface DecisionService {
  /** The name each decision point asks it by. */
  readonly name: DecisionServiceName;
  /** Where the service is: the hosted one, or an open server that speaks the same format. */
  readonly baseUrl: HttpsUrl;
  /** The model asked for. An answer that names another is refused. */
  readonly model: string;
  /**
   * The role the session asks as. It holds no tools, so no agent can be it
   * (DM3). Services may share a role only when they share the endpoint: a
   * role makes one request, at one address.
   */
  readonly role: RoleName;
  readonly pricing: DecisionPricing;
  /** How many times an identical request may be repeated after a 429 or a 529. */
  readonly retries: Count;
  /** The largest state that is sent, in bytes. A larger one is not cut: nothing is sent (DM6). */
  readonly maxStateBytes: Count;
  /** How long one decision may take in all, repeats included. */
  readonly deadlineMs: Count;
}

/** Off, or the decision services a session may ask, each under its own name: a hosted one, an open server, or several models of one. */
export type DecisionsConfig = { readonly kind: 'Off' } | { readonly kind: 'On'; readonly services: NonEmptyArray<DecisionService> };

/** The service of `name`, if the configuration has decisions on and a service of that name. */
export function decisionService(decisions: DecisionsConfig, name: DecisionServiceName): DecisionService | undefined {
  return decisions.kind === 'On' ? decisions.services.find((service) => service.name === name) : undefined;
}

/** The longest a decision of any configured service may take: what an effect that may ask one is given beyond its own deadline. */
export function longestDecisionMs(decisions: DecisionsConfig): number {
  return decisions.kind === 'On' ? Math.max(...decisions.services.map((service) => service.deadlineMs)) : 0;
}

/** A sealed function (26.3). */
export interface ProgramHookConfig {
  readonly kind: 'Program';
  readonly name: HookName;
  readonly points: NonEmptyArray<HookPoint>;
  readonly filter: HookFilter;
  /** JavaScript: the body of a function of `event` that returns a verdict (26.3). */
  readonly source: string;
}

/** A yes/no question put to a decision service (27.4): the configuration's, or one the user wrote in a session. */
export interface DecisionHookConfig extends DecisionHookSpec {
  readonly kind: 'Decision';
}

export type HookConfig = ProgramHookConfig | DecisionHookConfig | CommandHookConfig;

export function decideFirstThresholds(setting: Extract<DecideFirst, { kind: 'On' }>): YesNoThresholds {
  return { yesAtLeast: setting.passAtLeast, noAtMost: setting.failAtMost };
}

/** The host and path of the service's one endpoint. */
export function decisionEndpoint(service: DecisionService): { readonly host: HostName; readonly path: string } {
  const base = service.baseUrl.path.endsWith('/') ? service.baseUrl.path.slice(0, -1) : service.baseUrl.path;
  return { host: service.baseUrl.host, path: `${base}${SYSTEM_ONE_PATH}` };
}

const pricing: Codec<DecisionPricing> = fields<DecisionPricing>({ inputPerMillion: wire.microUsd, outputPerMillion: wire.microUsd });

export function decisionsCodec(httpsUrl: Codec<HttpsUrl>): Codec<DecisionsConfig> {
  const service = fields<DecisionService>({
    name: wire.decisionServiceName,
    baseUrl: httpsUrl,
    model: string,
    role: wire.roleName,
    pricing,
    retries: wire.count,
    maxStateBytes: wire.count,
    deadlineMs: wire.count,
  });
  return tagged<DecisionsConfig, 'kind'>('kind', { Off: {}, On: { services: nonEmptyList(service) } });
}

const onYes: Codec<DecisionHookEffect> = tagged<DecisionHookEffect, 'kind'>('kind', { Deny: { reason: string }, AddContext: { text: string } });

export function hookConfigCodec(filter: Codec<HookFilter>): Codec<HookConfig> {
  const base = { name: wire.hookName, points: nonEmptyList(oneOf(HOOK_POINTS)), filter };
  return tagged<HookConfig, 'kind'>('kind', {
    Program: { ...base, source: string },
    Command: { ...base, command: string, timeout: commandTimeout },
    Decision: {
      ...base,
      question: fields({ instructions: string, yes: string, no: string }),
      service: wire.decisionServiceName,
      onYes,
      thresholds: wire.yesNoThresholds,
      mode: wire.decisionMode,
    },
  });
}

export const decideFirstCodec: Codec<DecideFirst> = tagged<DecideFirst, 'kind'>('kind', {
  Off: {},
  On: { service: wire.decisionServiceName, passAtLeast: wire.probability, failAtMost: wire.probability, mode: wire.decisionMode },
});

/** What a decision hook must be, whether the configuration or the user wrote it (27.4). */
export function checkDecisionHook(decisions: DecisionsConfig, hook: DecisionHookConfig): readonly string[] {
  const problems: string[] = [];
  const at = `hook "${hook.name}"`;
  if (decisionService(decisions, hook.service) === undefined) problems.push(`${at} asks the decision service "${hook.service}", and decisions has no service of that name`);
  for (const point of hook.points) {
    const effect = decisionEffectAt(point);
    if (effect === 'NotADecisionPoint') {
      problems.push(`${at} is a decision hook at ${point}; a decision hook attaches only at ${DECISION_HOOK_POINTS.join(', ')}`);
    } else if (effect !== hook.onYes.kind) {
      // DM4: before an action "yes" denies; after one it adds context. Neither can do the other's work.
      problems.push(`${at}: at ${point} a "yes" can only be "${effect}", and onYes is "${hook.onYes.kind}"`);
    }
  }
  for (const [key, text] of [['instructions', hook.question.instructions], ['yes', hook.question.yes], ['no', hook.question.no]] as const) {
    if (text.trim() === '') problems.push(`${at}: question.${key} is empty; a question states its instructions and both meanings in words`);
  }
  if ((hook.onYes.kind === 'Deny' ? hook.onYes.reason : hook.onYes.text).trim() === '') problems.push(`${at}: onYes has no text for the model`);
  const thresholds = yesNoThresholdsProblem(hook.thresholds);
  if (thresholds.kind === 'Some') problems.push(`${at}: thresholds: ${thresholds.value}`);
  return problems;
}

/** A service's own settings, apart from what it must agree with elsewhere. */
function checkServiceSettings(config: Config, service: DecisionService): readonly string[] {
  const problems: string[] = [];
  const at = `decisions service "${service.name}"`;
  if (service.model.trim() === '') problems.push(`${at}: model is empty`);
  if (service.baseUrl.query !== '') problems.push(`${at}: baseUrl may not have a query`);
  if (service.maxStateBytes < 1) problems.push(`${at}: maxStateBytes must be at least 1`);
  if (service.deadlineMs < 1) problems.push(`${at}: deadlineMs must be at least 1`);
  const role = config.roles.find((candidate) => candidate.name === service.role);
  if (role === undefined) problems.push(`${at}: role "${service.role}" is not in the role catalogue`);
  else if (role.tools.length > 0) problems.push(`${at}: role "${service.role}" holds tools; the role the session asks a decision service as must hold none, so that no agent can ask as it`);
  if (service.role === config.rootRole) problems.push(`${at}: role "${service.role}" is the root role`);
  if (service.role === config.acceptanceJudge.role) problems.push(`${at}: role "${service.role}" is the acceptance judge's role`);
  return problems;
}

/**
 * DM3: each service is reached by a role that holds no tools, at one exact
 * path. An agent's role is never allowed at a service's host, so nothing an
 * agent sends can carry a service's key or be answered by it. Services share a
 * role only when they share the endpoint, so a role still makes one request.
 */
function checkServices(config: Config, services: NonEmptyArray<DecisionService>): readonly string[] {
  const problems: string[] = [];
  const names = new Set<string>();
  for (const service of services) {
    if (names.has(service.name)) problems.push(`decisions has two services named "${service.name}"`);
    names.add(service.name);
    problems.push(...checkServiceSettings(config, service));
  }
  const where = (service: DecisionService): string => {
    const endpoint = decisionEndpoint(service);
    return `${endpoint.host}${endpoint.path}`;
  };
  // A role's endpoint: the one every service it asks for shares.
  const endpointOf = new Map<RoleName, string>();
  for (const service of services) {
    const known = endpointOf.get(service.role);
    if (known === undefined) endpointOf.set(service.role, where(service));
    else if (known !== where(service)) problems.push(`decisions service "${service.name}" is asked as role "${service.role}" at ${where(service)}, and that role asks another service at ${known}; services share a role only when they share the endpoint`);
  }
  const hosts = new Set(services.map((service) => decisionEndpoint(service).host));
  const rolesAt = (host: string): readonly string[] => services.filter((service) => decisionEndpoint(service).host === host).map((service) => service.role);
  for (const rule of config.egress.rules) {
    if (hosts.has(rule.host)) {
      for (const name of rule.roles) {
        if (!rolesAt(rule.host).includes(name)) problems.push(`egress rule "${rule.id}" allows role "${name}" at the decision service host ${rule.host}; only the roles of the decision services there may be allowed there`);
      }
    }
    for (const [role, endpoint] of endpointOf) {
      if (!rule.roles.includes(role)) continue;
      const exact = rule.path.kind === 'Exact' && `${rule.host}${rule.path.path}` === endpoint && rule.methods.length === 1 && rule.methods[0] === 'POST';
      if (!exact) problems.push(`egress rule "${rule.id}" allows decision service role "${role}" something other than POST on exactly ${endpoint}; that role makes this one request and no other`);
    }
  }
  for (const [role, endpoint] of endpointOf) {
    const reaches = config.egress.rules.some((rule) => rule.roles.includes(role) && rule.path.kind === 'Exact' && `${rule.host}${rule.path.path}` === endpoint);
    if (!reaches) problems.push(`no egress rule lets decision service role "${role}" POST on exactly ${endpoint} (a rule with pathExact)`);
  }
  for (const binding of config.egress.bindings) {
    for (const host of binding.hosts) {
      if (!hosts.has(host)) continue;
      for (const name of binding.roles) {
        if (!rolesAt(host).includes(name)) problems.push(`secret "${binding.secret}" is bound to role "${name}" at the decision service host ${host}; only the roles of the decision services there may carry a secret there`);
      }
    }
  }
  for (const service of services) {
    const host = decisionEndpoint(service).host;
    const bound = config.egress.bindings.some((binding) => binding.hosts.includes(host) && binding.roles.includes(service.role));
    if (!bound) problems.push(`no secret is bound to role "${service.role}" at ${host} for decisions service "${service.name}": the service's key is attached by the egress proxy or not at all`);
  }
  // A service's key is the decision services' alone: a binding of the same secret to any other host would carry it elsewhere.
  const keys = new Set(config.egress.bindings.filter((binding) => binding.hosts.some((host) => hosts.has(host))).map((binding) => binding.secret));
  for (const binding of config.egress.bindings) {
    if (!keys.has(binding.secret)) continue;
    const elsewhere = binding.hosts.filter((host) => !hosts.has(host));
    if (elsewhere.length > 0) problems.push(`secret "${binding.secret}" is a decision service's key and is also bound to ${elsewhere.join(', ')}; it may be bound to decision service hosts alone`);
  }
  return problems;
}

/** What the decision settings must agree with elsewhere in the configuration. */
export function checkDecisions(config: Config): readonly string[] {
  const problems: string[] = [];
  const decisionHooks = config.hooks.filter((hook) => hook.kind === 'Decision');
  const decideFirst = config.acceptanceJudge.decideFirst;
  if (config.decisions.kind === 'Off') {
    // No silent "off": a decision point with no service to ask is a configuration that contradicts itself.
    for (const hook of decisionHooks) problems.push(`hook "${hook.name}" is a decision hook, but decisions is "Off"`);
    if (decideFirst.kind === 'On') problems.push('acceptanceJudge.decideFirst is "On", but decisions is "Off"');
    return problems;
  }
  problems.push(...checkServices(config, config.decisions.services));
  for (const hook of decisionHooks) problems.push(...checkDecisionHook(config.decisions, hook));
  if (decideFirst.kind === 'On') {
    if (decisionService(config.decisions, decideFirst.service) === undefined) problems.push(`acceptanceJudge.decideFirst asks the decision service "${decideFirst.service}", and decisions has no service of that name`);
    const thresholds = yesNoThresholdsProblem(decideFirstThresholds(decideFirst));
    if (thresholds.kind === 'Some') problems.push(`acceptanceJudge.decideFirst: failAtMost (${decideFirst.failAtMost}) must be below passAtLeast (${decideFirst.passAtLeast})`);
  }
  // 24.4: with "local-key" the request would leave from the page itself, to a service not known to accept one from a browser.
  if (config.browser.kind === 'Browser' && config.browser.modelAccess.kind === 'local-key') {
    problems.push('decisions is "On" with browser.modelAccess "local-key": a decision service is reached from a browser only through a relay');
  }
  return problems;
}
