// The user's changes to a session's decisions (27.7), checked against the
// configuration before an agent is told of them: a hook the user sets or writes
// is checked as the configuration's are (27.4), and asks only a service the
// configuration names. Nothing here widens what a decision can do: a "yes"
// still only denies before an action or adds context after one (DM4).

import { err, none, ok, sameDecisionHook, some, yesNoThresholdsProblem } from '@fwa/core';
import type { DecideFirst, DecisionHookSpec, DecisionSettings, HookName, Result } from '@fwa/core';
import type { client } from '@fwa/codec';
import { checkDecisionHook, decisionService } from '../config/config.ts';
import type { Config } from '../config/config.ts';

function configuredDecisionHook(config: Config, name: HookName): DecisionHookSpec | undefined {
  const hook = config.hooks.find((candidate) => candidate.name === name);
  return hook !== undefined && hook.kind === 'Decision' ? hook : undefined;
}

function checkDecideFirst(config: Config, first: DecideFirst): readonly string[] {
  if (first.kind === 'Off') return [];
  const problems: string[] = [];
  if (decisionService(config.decisions, first.service) === undefined) problems.push(`the judge would ask the decision service "${first.service}", and decisions has no service of that name`);
  const thresholds = yesNoThresholdsProblem({ yesAtLeast: first.passAtLeast, noAtMost: first.failAtMost });
  if (thresholds.kind === 'Some') problems.push(`the judge's thresholds: ${thresholds.value}`);
  return problems;
}

function withHook(settings: DecisionSettings, spec: DecisionHookSpec): DecisionSettings {
  const at = settings.hooks.findIndex((candidate) => candidate.name === spec.name);
  const hooks = at === -1 ? [...settings.hooks, spec] : settings.hooks.map((candidate, index) => (index === at ? spec : candidate));
  return { ...settings, hooks };
}

function withoutHook(settings: DecisionSettings, name: HookName): DecisionSettings {
  return { ...settings, hooks: settings.hooks.filter((candidate) => candidate.name !== name) };
}

/**
 * The settings with one change made, or why it cannot be. A hook set back
 * exactly as configured is no longer a change, so the settings say only what
 * differs from the configuration.
 */
export function applyDecisionChange(config: Config, settings: DecisionSettings, change: client.DecisionChange): Result<DecisionSettings, string> {
  const written = (name: HookName): boolean => settings.hooks.some((spec) => spec.name === name) && configuredDecisionHook(config, name) === undefined;
  const checked = (spec: DecisionHookSpec): Result<DecisionHookSpec, string> => {
    const problems = checkDecisionHook(config.decisions, { kind: 'Decision', ...spec });
    return problems.length === 0 ? ok(spec) : err(problems.join('; '));
  };
  switch (change.kind) {
    case 'Off': {
      if (written(change.hook)) return err(`"${change.hook}" is a hook written in this session: remove it instead`);
      if (configuredDecisionHook(config, change.hook) === undefined) return err(`the configuration has no decision hook named "${change.hook}"`);
      return ok(settings.off.includes(change.hook) ? settings : { ...settings, off: [...settings.off, change.hook] });
    }
    case 'On': {
      if (!settings.off.includes(change.hook)) return err(`the hook "${change.hook}" is not turned off`);
      return ok({ ...settings, off: settings.off.filter((name) => name !== change.hook) });
    }
    case 'Set': {
      const configured = configuredDecisionHook(config, change.hook.name);
      if (configured === undefined && !written(change.hook.name)) return err(`this session has no decision hook named "${change.hook.name}"; add it instead`);
      const spec = checked(change.hook);
      if (!spec.ok) return spec;
      // A hook set back as configured is the configuration's again.
      if (configured !== undefined && sameAsConfigured(configured, spec.value)) return ok(withoutHook(settings, spec.value.name));
      return ok(withHook(settings, spec.value));
    }
    case 'Add': {
      if (config.hooks.some((hook) => hook.name === change.hook.name) || settings.hooks.some((spec) => spec.name === change.hook.name)) {
        return err(`this session has a hook named "${change.hook.name}" already`);
      }
      const spec = checked(change.hook);
      return spec.ok ? ok(withHook(settings, spec.value)) : spec;
    }
    case 'Remove': {
      if (!settings.hooks.some((spec) => spec.name === change.hook)) {
        return err(configuredDecisionHook(config, change.hook) === undefined ? `this session has no hook written or changed named "${change.hook}"` : `the hook "${change.hook}" is as configured: turn it off instead`);
      }
      return ok(withoutHook(settings, change.hook));
    }
    case 'Judge': {
      if (change.decideFirst.kind === 'None') return ok({ ...settings, judge: none });
      const problems = checkDecideFirst(config, change.decideFirst.value);
      return problems.length === 0 ? ok({ ...settings, judge: some(change.decideFirst.value) }) : err(problems.join('; '));
    }
    case 'Reset':
      return ok({ off: [], hooks: [], judge: none });
  }
}

function sameAsConfigured(configured: DecisionHookSpec, spec: DecisionHookSpec): boolean {
  // The configuration's own hook object has `kind` beside the spec; compare the spec's fields only.
  const { name, points, filter, question, service, onYes, thresholds, mode, probes, rule, budget } = configured;
  return sameDecisionHook({ name, points, filter, question, service, onYes, thresholds, mode, probes, rule, budget }, spec);
}

/** What the user sees of a session's decisions, with the settings it has now. */
export function decisionsView(config: Config, settings: DecisionSettings): client.DecisionsView {
  const hooks: client.DecisionHookView[] = [];
  for (const hook of config.hooks) {
    if (hook.kind !== 'Decision') continue;
    const changed = settings.hooks.find((spec) => spec.name === hook.name);
    const { kind: _kind, ...spec } = hook;
    hooks.push({ spec: changed ?? spec, origin: changed === undefined ? 'Configured' : 'Changed', on: !settings.off.includes(hook.name) });
  }
  for (const spec of settings.hooks) if (configuredDecisionHook(config, spec.name) === undefined) hooks.push({ spec, origin: 'Written', on: true });
  const configured = config.acceptanceJudge.decideFirst;
  return {
    services: config.decisions.kind === 'On' ? config.decisions.services.map((service) => ({ name: service.name, model: service.model })) : [],
    hooks,
    judge: { configured, current: settings.judge.kind === 'Some' ? settings.judge.value : configured },
    settings,
  };
}
