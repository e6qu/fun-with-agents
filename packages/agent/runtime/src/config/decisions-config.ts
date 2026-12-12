// The configuration of decision models (section 27): the services, the two
// kinds of hook, and whether a judged check is put to a decision model first.
// Every setting is required. What is checked here is what keeps a decision
// from being more than it is: each service is reached by a role that holds no
// tools, at one exact path, and a "yes" can only deny or add context.

import { DECISION_HOOK_POINTS, HOOK_POINTS, PROBE_RULES, decisionEffectAt, hookFilterProblems, sameSecretSource, yesNoThresholdsProblem } from '@fwa/core';
import type {
  TypeShape,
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
  Option,
  RoleName,
  YesNoThresholds,
} from '@fwa/core';
import { fields, list, nonEmptyList, oneOf, optional, string, tagged, wire } from '@fwa/codec';
import type { Codec } from '@fwa/codec';
import type { Config } from './config.ts';
import { commandTimeout } from './hooks-config.ts';
import type { CommandHookConfig } from './hooks-config.ts';

/**
 * The format a decision service speaks, and so the one request it is sent (27.2):
 *
 * - `SystemOne`: `POST /v1/systemone`, a decision model's own format (the hosted
 *   Jev, and open servers that speak it).
 * - `OpenAIDecisions`: OpenAI's `POST /v1/decisions`, typed answers from a
 *   decision model.
 * - `ZeroShotClassification`: a Hugging Face zero-shot classifier,
 *   `POST /models/<model>`, as the Inference Providers router serves one. It
 *   scores how far the state entails each meaning; it reads no instructions.
 * - `AnthropicMessages`, `OpenAIResponses`, `ChatCompletions`: a language
 *   model told to answer in a JSON schema, a probability for each question
 *   (`POST /v1/messages`, `/v1/responses`, `/v1/chat/completions`; the last is
 *   also what the Hugging Face router and open servers speak). The
 *   probability is what the model writes, not one the service measures.
 */
export const DECISION_APIS = ['SystemOne', 'OpenAIDecisions', 'ZeroShotClassification', 'AnthropicMessages', 'OpenAIResponses', 'ChatCompletions'] as const;
export type DecisionApi = (typeof DECISION_APIS)[number];

/** The path of the one request a System One service is sent, under the base URL's path. */
export const SYSTEM_ONE_PATH = '/v1/systemone';

/** The path of each format's one request, under the base URL's path. A zero-shot classifier's names its model. */
export function decisionApiPath(api: DecisionApi, model: string): string {
  switch (api) {
    case 'SystemOne':
      return SYSTEM_ONE_PATH;
    case 'OpenAIDecisions':
      return '/v1/decisions';
    case 'ZeroShotClassification':
      return `/models/${model}`;
    case 'AnthropicMessages':
      return '/v1/messages';
    case 'OpenAIResponses':
      return '/v1/responses';
    case 'ChatCompletions':
      return '/v1/chat/completions';
  }
}

/** A model name that is a path under `/models/`: an owner and a name, or a name, of letters, digits, `.`, `_` and `-`. */
const MODEL_PATH = /^(?:[A-Za-z0-9][A-Za-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9._-]*$/;

export interface DecisionService {
  /** The name each decision point asks it by. */
  readonly name: DecisionServiceName;
  /** The format it speaks, and so the request it is sent. */
  readonly api: DecisionApi;
  /** Where the service is: the hosted one, or an open server that speaks the same format. */
  readonly baseUrl: HttpsUrl;
  /** The model asked for. An answer that names another is refused (a zero-shot classifier's answer names none: its address does). */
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
  return { host: service.baseUrl.host, path: `${base}${decisionApiPath(service.api, service.model)}` };
}

/**
 * A setting that must be stated, and may be stated as `null`: the service has
 * no such thing (DM1: nothing is left out to mean it).
 */
function orNull<T>(inner: Codec<T>): Codec<Option<T>> {
  // `optional` reads `null` as none and writes none as `null`; this codec is
  // not an optional field, so a missing one is an error that names it.
  const absent = optional(inner);
  return {
    get shape(): TypeShape {
      return absent.shape;
    },
    read: absent.read,
    encode: absent.encode,
  };
}

const pricing: Codec<DecisionPricing> = fields<DecisionPricing>({
  inputPerMillion: wire.microUsd,
  outputPerMillion: wire.microUsd,
  // null: the service offers no such price, and the tokens it reads from its cache, or writes to it, are priced as any other input.
  cachedInputPerMillion: orNull(wire.microUsd),
  cacheWritePerMillion: orNull(wire.microUsd),
  perAnswer: wire.microUsd,
});

/** A name a vendor moves to each new release: the answer names the version that answered, and a threshold fitted on one version is not fitted on the next (DM2). */
const MODEL_ALIAS = /-(latest|preview)$/;

export function decisionsCodec(httpsUrl: Codec<HttpsUrl>): Codec<DecisionsConfig> {
  const service = fields<DecisionService>({
    name: wire.decisionServiceName,
    api: oneOf(DECISION_APIS),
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
      // Stated in the configuration, none, "AllYes" and "Unlimited" included (DM1).
      probes: list(wire.decisionProbe),
      rule: oneOf(PROBE_RULES),
      budget: wire.decisionBudget,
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
  for (const problem of hookFilterProblems(hook.points, hook.filter)) problems.push(`${at}: ${problem}`);
  for (const [key, text] of [['instructions', hook.question.instructions], ['yes', hook.question.yes], ['no', hook.question.no]] as const) {
    if (text.trim() === '') problems.push(`${at}: question.${key} is empty; a question states its instructions and both meanings in words`);
  }
  if ((hook.onYes.kind === 'Deny' ? hook.onYes.reason : hook.onYes.text).trim() === '') problems.push(`${at}: onYes has no text for the model`);
  // A zero-shot classifier is given the two meanings as its labels and scores each: two equal labels are one, and nothing can tell them apart.
  if (decisionService(decisions, hook.service)?.api === 'ZeroShotClassification' && hook.question.yes.trim() === hook.question.no.trim()) {
    problems.push(`${at}: question.yes and question.no are the same text, and the zero-shot classifier "${hook.service}" scores the state against each of them`);
  }
  const thresholds = yesNoThresholdsProblem(hook.thresholds);
  if (thresholds.kind === 'Some') problems.push(`${at}: thresholds: ${thresholds.value}`);
  if (hook.budget.kind === 'PerUserTurn' && hook.budget.acts < 1) problems.push(`${at}: budget.acts must be at least 1; a hook that may never act is one in shadow mode`);
  const names = new Set<string>();
  for (const probe of hook.probes) {
    const where = `${at}: probe "${probe.name}"`;
    if (probe.name.trim() === '') problems.push(`${at}: a probe has no name; each is fitted and reported under its own`);
    else if (names.has(probe.name)) problems.push(`${where} is named twice`);
    else if (probe.name === hook.name) problems.push(`${where} has the hook's name, which its own question is recorded under`);
    names.add(probe.name);
    for (const [key, text] of [['instructions', probe.question.instructions], ['yes', probe.question.yes], ['no', probe.question.no]] as const) {
      if (text.trim() === '') problems.push(`${where}: question.${key} is empty`);
    }
    if (decisionService(decisions, hook.service)?.api === 'ZeroShotClassification' && probe.question.yes.trim() === probe.question.no.trim()) {
      problems.push(`${where}: question.yes and question.no are the same text, and the zero-shot classifier "${hook.service}" scores the state against each of them`);
    }
    const own = yesNoThresholdsProblem(probe.thresholds);
    if (own.kind === 'Some') problems.push(`${where}: thresholds: ${own.value}`);
  }
  return problems;
}

/** A service's own settings, apart from what it must agree with elsewhere. */
function checkServiceSettings(config: Config, service: DecisionService): readonly string[] {
  const problems: string[] = [];
  const at = `decisions service "${service.name}"`;
  if (service.model.trim() === '') problems.push(`${at}: model is empty`);
  else if (MODEL_ALIAS.test(service.model)) problems.push(`${at}: model "${service.model}" is an alias, which moves to each new release; name the version, as the service's model list gives it (DM2)`);
  // The model is part of the address: it may only name a model, never another path.
  else if (service.api === 'ZeroShotClassification' && !MODEL_PATH.test(service.model)) problems.push(`${at}: model "${service.model}" is not a model name that can be part of the address (an owner and a name, of letters, digits, ".", "_" and "-")`);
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
 * path, and its key is carried by such roles alone. So no agent can ask as a
 * service's role or send its key. An agent's role may be allowed at a
 * service's host with a key of its own (a model vendor's host serves the
 * agents' model and a decision model alike); what it sends there is its own
 * request, on its own key and budget, and no decision is made of it. Services
 * share a role only when they share the endpoint, so a role still makes one
 * request.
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
  const decisionRoles = new Set<string>(services.map((service) => service.role));
  const hosts = new Set(services.map((service) => decisionEndpoint(service).host));
  for (const rule of config.egress.rules) {
    // A rule that lets a decision service's role through is that role's alone: an agent's role at the same host has a rule of its own.
    const mixed = rule.roles.filter((role) => !decisionRoles.has(role));
    if (rule.roles.some((role) => decisionRoles.has(role)) && mixed.length > 0) {
      problems.push(`egress rule "${rule.id}" allows decision service roles and also role${mixed.length > 1 ? 's' : ''} ${mixed.map((role) => `"${role}"`).join(', ')}; a decision service's role has a rule of its own`);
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
  for (const service of services) {
    const host = decisionEndpoint(service).host;
    const bound = config.egress.bindings.some((binding) => binding.hosts.includes(host) && binding.roles.includes(service.role));
    if (!bound) problems.push(`no secret is bound to role "${service.role}" at ${host} for decisions service "${service.name}": the service's key is attached by the egress proxy or not at all`);
  }
  // A service's key is the decision services' alone: bound to their roles, at their hosts, and to nothing else.
  // A credential minted from the same client secret as a service's key is that key (M4).
  const keys = config.egress.bindings.filter((binding) => binding.roles.some((role) => decisionRoles.has(role))).map((binding) => binding.secret);
  for (const binding of config.egress.bindings) {
    if (!keys.some((key) => sameSecretSource(key, binding.secret, config.egress.credentials))) continue;
    const others = binding.roles.filter((role) => !decisionRoles.has(role));
    if (others.length > 0) problems.push(`secret "${binding.secret}" is a decision service's key and is also bound to role${others.length > 1 ? 's' : ''} ${others.map((role) => `"${role}"`).join(', ')}; a decision service's key is carried by decision service roles alone, so a service on a host the agents also use needs a key of its own`);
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
