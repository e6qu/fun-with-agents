// The configuration of decision models (section 27): the service, the two
// kinds of hook, and whether a judged check is put to the decision model first.
// Every setting is required. What is checked here is what keeps a decision
// from being more than it is: the service is reached by one role that holds no
// tools, at one exact path, and a "yes" can only deny or add context.

import { DECISION_HOOK_POINTS, HOOK_POINTS, decisionEffectAt, yesNoThresholdsProblem } from '@fwa/core';
import type {
  Count,
  DecisionHookEffect,
  DecisionMode,
  DecisionPricing,
  HookFilter,
  HookName,
  HookPoint,
  HostName,
  HttpsUrl,
  NonEmptyArray,
  Probability,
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
  /** Where the service is: the hosted one, or an open server that speaks the same format. */
  readonly baseUrl: HttpsUrl;
  /** The model asked for. An answer that names another is refused. */
  readonly model: string;
  /** The role the session asks as. It holds no tools, so no agent can be it (DM3). */
  readonly role: RoleName;
  readonly pricing: DecisionPricing;
  /** How many times an identical request may be repeated after a 429 or a 529. */
  readonly retries: Count;
  /** The largest state that is sent, in bytes. A larger one is not cut: nothing is sent (DM6). */
  readonly maxStateBytes: Count;
  /** How long one decision may take in all, repeats included. */
  readonly deadlineMs: Count;
}

export type DecisionsConfig = { readonly kind: 'Off' } | { readonly kind: 'On'; readonly service: DecisionService };

/** A sealed function (26.3). */
export interface ProgramHookConfig {
  readonly kind: 'Program';
  readonly name: HookName;
  readonly points: NonEmptyArray<HookPoint>;
  readonly filter: HookFilter;
  /** JavaScript: the body of a function of `event` that returns a verdict (26.3). */
  readonly source: string;
}

/** A yes/no question put to the decision service (27.4). */
export interface DecisionHookConfig {
  readonly kind: 'Decision';
  readonly name: HookName;
  readonly points: NonEmptyArray<HookPoint>;
  readonly filter: HookFilter;
  /** Both meanings are stated in words: an answer follows the words, not the option's name (27.4). */
  readonly question: { readonly instructions: string; readonly yes: string; readonly no: string };
  /** What a decided "yes" does. Nothing else does anything. */
  readonly onYes: DecisionHookEffect;
  readonly thresholds: YesNoThresholds;
  readonly mode: DecisionMode;
}

export type HookConfig = ProgramHookConfig | DecisionHookConfig | CommandHookConfig;

/** Whether a judged acceptance check is put to the decision model before the judge model (27.5). */
export type DecideFirst =
  | { readonly kind: 'Off' }
  | { readonly kind: 'On'; readonly passAtLeast: Probability; readonly failAtMost: Probability; readonly mode: DecisionMode };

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
    baseUrl: httpsUrl,
    model: string,
    role: wire.roleName,
    pricing,
    retries: wire.count,
    maxStateBytes: wire.count,
    deadlineMs: wire.count,
  });
  return tagged<DecisionsConfig, 'kind'>('kind', { Off: {}, On: { service } });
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
      onYes,
      thresholds: wire.yesNoThresholds,
      mode: wire.decisionMode,
    },
  });
}

export const decideFirstCodec: Codec<DecideFirst> = tagged<DecideFirst, 'kind'>('kind', {
  Off: {},
  On: { passAtLeast: wire.probability, failAtMost: wire.probability, mode: wire.decisionMode },
});

function checkHook(hook: DecisionHookConfig): readonly string[] {
  const problems: string[] = [];
  const at = `hook "${hook.name}"`;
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

/**
 * DM3: the service is reached by one role, which holds no tools, at one exact
 * path. An agent's role is never allowed there, so nothing an agent sends can
 * carry the service's key or be answered by it.
 */
function checkService(config: Config, service: DecisionService): readonly string[] {
  const problems: string[] = [];
  const endpoint = decisionEndpoint(service);
  const where = `${endpoint.host}${endpoint.path}`;
  if (service.model.trim() === '') problems.push('decisions.service.model is empty');
  if (service.baseUrl.query !== '') problems.push('decisions.service.baseUrl may not have a query');
  if (service.maxStateBytes < 1) problems.push('decisions.service.maxStateBytes must be at least 1');
  if (service.deadlineMs < 1) problems.push('decisions.service.deadlineMs must be at least 1');
  const role = config.roles.find((candidate) => candidate.name === service.role);
  if (role === undefined) problems.push(`decisions.service.role "${service.role}" is not in the role catalogue`);
  else if (role.tools.length > 0) problems.push(`decisions.service.role "${service.role}" holds tools; the role the session asks the decision service as must hold none, so that no agent can ask as it`);
  if (service.role === config.rootRole) problems.push(`decisions.service.role "${service.role}" is the root role`);
  if (service.role === config.acceptanceJudge.role) problems.push(`decisions.service.role "${service.role}" is the acceptance judge's role`);
  let reaches = false;
  for (const rule of config.egress.rules) {
    const here = rule.host === endpoint.host;
    const exact = here && rule.path.kind === 'Exact' && rule.path.path === endpoint.path && rule.methods.length === 1 && rule.methods[0] === 'POST';
    if (here) {
      for (const name of rule.roles) {
        if (name !== service.role) problems.push(`egress rule "${rule.id}" allows role "${name}" at the decision service's host ${endpoint.host}; only decisions.service.role may be allowed there`);
      }
    }
    if (!rule.roles.includes(service.role)) continue;
    if (exact) reaches = true;
    else problems.push(`egress rule "${rule.id}" allows decisions.service.role "${service.role}" something other than POST on exactly ${where}; that role makes this one request and no other`);
  }
  if (!reaches) problems.push(`no egress rule lets decisions.service.role "${service.role}" POST on exactly ${where} (a rule with pathExact)`);
  let bound = false;
  for (const binding of config.egress.bindings) {
    if (!binding.hosts.includes(endpoint.host)) continue;
    for (const name of binding.roles) {
      if (name !== service.role) problems.push(`secret "${binding.secret}" is bound to role "${name}" at the decision service's host ${endpoint.host}; only decisions.service.role may carry a secret there`);
    }
    if (binding.roles.includes(service.role)) bound = true;
  }
  if (!bound) problems.push(`no secret is bound to decisions.service.role "${service.role}" at ${endpoint.host}: the service's key is attached by the egress proxy or not at all`);
  // The key is the service's alone: a second binding of the same secret, to any host or role, would carry it elsewhere.
  const keys = config.egress.bindings.filter((binding) => binding.hosts.includes(endpoint.host)).map((binding) => binding.secret);
  for (const binding of config.egress.bindings) {
    if (!keys.includes(binding.secret)) continue;
    // A binding at the service's host itself is held to the service's role above.
    const elsewhere = binding.hosts.filter((host) => host !== endpoint.host);
    if (elsewhere.length > 0) problems.push(`secret "${binding.secret}" is the decision service's key and is also bound to ${elsewhere.join(', ')}; it may be bound to ${endpoint.host} alone`);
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
  problems.push(...checkService(config, config.decisions.service));
  for (const hook of decisionHooks) problems.push(...checkHook(hook));
  if (decideFirst.kind === 'On') {
    const thresholds = yesNoThresholdsProblem(decideFirstThresholds(decideFirst));
    if (thresholds.kind === 'Some') problems.push(`acceptanceJudge.decideFirst: failAtMost (${decideFirst.failAtMost}) must be below passAtLeast (${decideFirst.passAtLeast})`);
  }
  // 24.4: with "local-key" the request would leave from the page itself, to a service not known to accept one from a browser.
  if (config.browser.kind === 'Browser' && config.browser.modelAccess.kind === 'local-key') {
    problems.push('decisions is "On" with browser.modelAccess "local-key": a decision service is reached from a browser only through a relay');
  }
  return problems;
}
