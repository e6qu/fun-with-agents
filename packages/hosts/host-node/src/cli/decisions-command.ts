// `/decisions` in `fwa chat` (27.7): the session's decisions, and the user's
// changes to them, one per line. The line is read against the decisions the
// session has now, so a change names only what it changes; the session checks
// the result as it checks the configuration.

import { err, none, ok, some } from '@fwa/core';
import type { DecisionHookSpec, Result } from '@fwa/core';
import { client } from '@fwa/codec';

export type DecisionsCommand = { readonly kind: 'Show' } | { readonly kind: 'Help' } | { readonly kind: 'Change'; readonly change: client.DecisionChange; readonly done: string };

export const DECISIONS_USAGE = [
  '/decisions                                    the hooks every agent asks, and the judge',
  '/decisions off|on <hook>                      turn a hook of the configuration off, or on again',
  '/decisions mode <hook> shadow|act|act-stop    record only; follow the answer; follow it and stop without one',
  '/decisions thresholds <hook> <yes> <no>       a "yes" from <yes> up, a "no" up to <no>',
  '/decisions service <hook> <service>           ask another decision service',
  '/decisions tools <hook> <tool,...>|any        the tools it is asked about',
  '/decisions add <name> <Point,...> <service> | <question> | <what yes means> | <what no means> | <what a yes tells the model>',
  '                                              a question of your own, in shadow, yes ≥ 0.9, no ≤ 0.1',
  '/decisions remove <hook>                      remove a hook you wrote, or put a changed one back as configured',
  '/decisions judge off|configured|<service> <pass> <fail> <mode>',
  '/decisions reset                              undo every change',
].join('\n');

function hookOf(view: client.DecisionsView, name: string): Result<client.DecisionHookView, string> {
  const found = view.hooks.find((hook) => hook.spec.name === name);
  return found === undefined ? err(`this session has no decision hook named "${name}"; /decisions lists them`) : ok(found);
}

function edited(view: client.DecisionsView, name: string, change: (draft: client.DecisionHookDraft) => client.DecisionHookDraft, done: string): Result<DecisionsCommand, string> {
  const hook = hookOf(view, name);
  if (!hook.ok) return hook;
  const spec = client.decisionHookFromDraft(change(client.decisionHookDraft(hook.value.spec)), some<DecisionHookSpec>(hook.value.spec));
  return spec.ok ? ok({ kind: 'Change', change: { kind: 'Set', hook: spec.value }, done }) : spec;
}

/** What a `/decisions` line asks, or why it cannot be read. `argument` is the line after `/decisions`. */
export function parseDecisionsCommand(argument: string, view: client.DecisionsView): Result<DecisionsCommand, string> {
  const line = argument.trim();
  if (line === '') return ok({ kind: 'Show' });
  const [verb = '', ...words] = line.split(/\s+/);
  const wrong: Result<DecisionsCommand, string> = err(`/decisions ${verb} is not read so; say one of:\n${DECISIONS_USAGE}`);
  switch (verb) {
    case 'off':
    case 'on':
    case 'remove': {
      const [hook] = words;
      if (hook === undefined || words.length !== 1) return wrong;
      const name = hookOf(view, hook);
      if (!name.ok) return name;
      const kind = verb === 'off' ? 'Off' : verb === 'on' ? 'On' : 'Remove';
      return ok({ kind: 'Change', change: { kind, hook: name.value.spec.name }, done: verb === 'remove' ? `hook "${hook}" removed or put back` : `hook "${hook}" turned ${verb}` });
    }
    case 'mode': {
      const [hook, mode] = words;
      if (hook === undefined || mode === undefined || words.length !== 2) return wrong;
      return edited(view, hook, (draft) => ({ ...draft, mode }), `hook "${hook}" is in ${mode}`);
    }
    case 'thresholds': {
      const [hook, yes, no] = words;
      if (hook === undefined || yes === undefined || no === undefined || words.length !== 3) return wrong;
      return edited(view, hook, (draft) => ({ ...draft, yesAtLeast: yes, noAtMost: no }), `hook "${hook}": yes ≥ ${yes}, no ≤ ${no}`);
    }
    case 'service': {
      const [hook, service] = words;
      if (hook === undefined || service === undefined || words.length !== 2) return wrong;
      return edited(view, hook, (draft) => ({ ...draft, service }), `hook "${hook}" asks "${service}"`);
    }
    case 'tools': {
      const [hook, ...tools] = words;
      if (hook === undefined || tools.length === 0) return wrong;
      const said = tools.join(' ');
      return edited(view, hook, (draft) => ({ ...draft, tools: said === 'any' ? '' : said }), `hook "${hook}" is asked about ${said === 'any' ? 'every tool' : said}`);
    }
    case 'add': {
      const parts = line.slice(verb.length).split('|').map((part) => part.trim());
      const [head = '', question = '', yes = '', no = '', onYes = ''] = parts;
      const [name, points, service, ...extra] = head.split(/\s+/);
      if (parts.length !== 5 || name === undefined || points === undefined || service === undefined || extra.length > 0) return wrong;
      const draft: client.DecisionHookDraft = { name, points: points.split(','), tools: '', service, instructions: question, yes, no, onYes, yesAtLeast: '0.9', noAtMost: '0.1', mode: 'shadow' };
      const spec = client.decisionHookFromDraft(draft, none);
      return spec.ok ? ok({ kind: 'Change', change: { kind: 'Add', hook: spec.value }, done: `hook "${name}" added, in shadow` }) : spec;
    }
    case 'judge': {
      const [first, ...rest] = words;
      if (first === 'configured' && rest.length === 0) return ok({ kind: 'Change', change: { kind: 'Judge', decideFirst: none }, done: 'the judge is as configured' });
      if (first === 'off' && rest.length === 0) return ok({ kind: 'Change', change: { kind: 'Judge', decideFirst: some({ kind: 'Off' }) }, done: 'the judge model decides alone' });
      const [pass, fail, mode] = rest;
      if (first === undefined || pass === undefined || fail === undefined || mode === undefined || rest.length !== 3) return wrong;
      const decided = client.decideFirstFromDraft({ service: first, passAtLeast: pass, failAtMost: fail, mode });
      return decided.ok ? ok({ kind: 'Change', change: { kind: 'Judge', decideFirst: some(decided.value) }, done: `a check is put to "${first}" first` }) : decided;
    }
    case 'help':
      return ok({ kind: 'Help' });
    case 'reset':
      return words.length === 0 ? ok({ kind: 'Change', change: { kind: 'Reset' }, done: 'the decisions are as configured' }) : wrong;
    default:
      return wrong;
  }
}

/** The session's decisions, as `/decisions` says them: one line a hook, then the judge. */
export function renderDecisions(view: client.DecisionsView): string {
  if (view.services.length === 0) return '# decisions are off: the configuration names no decision service';
  const lines = [`# decision services: ${view.services.map((service) => `${service.name} (${service.model})`).join(', ')}`];
  if (view.hooks.length === 0) lines.push('# no decision hook; /decisions add writes one');
  for (const hook of view.hooks) lines.push(`# ${client.describeDecisionHook(hook)}`);
  const judge = client.describeDecideFirst(view.judge.current);
  lines.push(`# judge: ${judge}${view.settings.judge.kind === 'Some' ? ` (configured: ${client.describeDecideFirst(view.judge.configured)})` : ''}`);
  return lines.join('\n');
}
