// The Decisions tab (27.7): the session's decision hooks and the judge's
// setting, as every agent follows them, and the user's changes to them. A
// hook of the configuration can be turned off, changed and put back; a hook
// the user writes can be removed. The session checks every change as it
// checks the configuration, and says why when it refuses one.

import { DECISION_HOOK_POINTS, none, some } from '@fwa/core';
import { client } from '@fwa/codec';
import { button, el, emptyState, keepFocus, notice, scrollable, statusBadge, uid } from '@fwa/design';
import type { LazyView, ViewContext } from './context.ts';
import { message } from './context.ts';

type Inputs = { readonly [key in Exclude<keyof client.DecisionHookDraft, 'points'>]: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement };

function field(label: string, control: HTMLElement, help?: string): HTMLElement {
  const id = control.id === '' ? uid('decision-field') : control.id;
  control.id = id;
  if (help === undefined) return el('div', { class: 'fwa-field' }, el('label', { class: 'fwa-field-label', for: id }, label), control);
  // The help is read with the field, as the design system's text field does.
  const helpId = `${id}-help`;
  control.setAttribute('aria-describedby', helpId);
  return el('div', { class: 'fwa-field' }, el('label', { class: 'fwa-field-label', for: id }, label), control, el('p', { id: helpId, class: 'fwa-field-help' }, help));
}

function input(value: string, attributes: { readonly [key: string]: string } = {}): HTMLInputElement {
  const made = el('input', { class: 'fwa-input', type: 'text', ...attributes });
  made.value = value;
  return made;
}

function area(value: string): HTMLTextAreaElement {
  const made = el('textarea', { class: 'fwa-input', rows: '2' });
  made.value = value;
  return made;
}

function select(value: string, options: readonly { readonly value: string; readonly label: string }[]): HTMLSelectElement {
  const made = el('select', { class: 'fwa-select' }, ...options.map((option) => el('option', { value: option.value }, option.label)));
  made.value = value;
  return made;
}

const MODES = [
  { value: 'shadow', label: 'Shadow: record the answer only' },
  { value: 'act', label: 'Act: follow it; without one, go on' },
  { value: 'act-stop', label: 'Act: follow it; without one, stop' },
];

export class DecisionsTab implements LazyView {
  private readonly context: ViewContext;
  private readonly body = el('div', { class: 'view-body decisions' });
  private readonly problem = el('div', { role: 'alert' });
  private decisions: client.DecisionsView | undefined;

  constructor(context: ViewContext, panel: HTMLElement) {
    this.context = context;
    const scroll = el('div', { class: 'view-scroll' }, this.problem, this.body);
    scrollable(scroll, 'Decisions');
    panel.replaceChildren(scroll);
  }

  show(): void {
    void this.read();
  }

  update(): void {
    // The tab reads the session's decisions when it is shown and after each change; a conversation's events do not change them.
  }

  private async read(): Promise<void> {
    try {
      this.decisions = await this.context.api.decisions();
      this.draw();
    } catch (cause) {
      this.say(`Couldn't read the session's decisions: ${message(cause)}`);
    }
  }

  private say(text: string): void {
    this.problem.replaceChildren(text === '' ? '' : notice(text, { tone: 'error' }));
    if (text !== '') this.context.say(text, true);
  }

  private async change(change: client.DecisionChange, done: string): Promise<void> {
    try {
      this.decisions = await this.context.api.changeDecisions(change);
      this.say('');
      this.context.say(done, false);
      this.draw();
    } catch (cause) {
      this.say(message(cause));
    }
  }

  private draw(): void {
    const decisions = this.decisions;
    if (decisions === undefined) return;
    const parts: HTMLElement[] = [
      el(
        'div',
        { class: 'view-head' },
        el('h2', { class: 'view-title' }, 'Decisions'),
        el('span', { class: 'view-meta' }, decisions.services.length === 0 ? 'Off' : decisions.services.map((service) => `${service.name} (${service.model})`).join(' · ')),
      ),
    ];
    if (decisions.services.length === 0) {
      parts.push(emptyState({ title: 'Decisions are off', body: 'The configuration names no decision service, so no hook can ask one. Add a service under "decisions" in the configuration.' }));
      keepFocus(this.body, () => this.body.replaceChildren(...parts));
      return;
    }
    parts.push(el('p', { class: 'view-note' }, 'Every agent of the session follows these. A change is recorded, so it holds when the session is opened again.'));
    for (const hook of decisions.hooks) parts.push(this.hookCard(decisions, hook));
    parts.push(this.judgeCard(decisions));
    parts.push(this.addCard(decisions));
    if (decisions.settings.off.length > 0 || decisions.settings.hooks.length > 0 || decisions.settings.judge.kind === 'Some') {
      parts.push(button('Undo every change', { variant: 'danger', onClick: () => void this.change({ kind: 'Reset' }, 'The decisions are as configured again') }));
    }
    keepFocus(this.body, () => this.body.replaceChildren(...parts));
  }

  private form(decisions: client.DecisionsView, draft: client.DecisionHookDraft, named: boolean): { readonly element: HTMLElement; readonly read: () => client.DecisionHookDraft } {
    const services = decisions.services.map((service) => ({ value: service.name, label: `${service.name} (${service.model})` }));
    const inputs: Inputs = {
      name: input(draft.name, named ? { readonly: '' } : {}),
      tools: input(draft.tools),
      service: select(draft.service, services),
      instructions: area(draft.instructions),
      yes: area(draft.yes),
      no: area(draft.no),
      onYes: area(draft.onYes),
      yesAtLeast: input(draft.yesAtLeast, { inputmode: 'decimal' }),
      noAtMost: input(draft.noAtMost, { inputmode: 'decimal' }),
      mode: select(draft.mode, MODES),
    };
    const points = DECISION_HOOK_POINTS.map((point) => {
      const box = el('input', { type: 'checkbox', value: point });
      box.checked = draft.points.includes(point);
      return { point, box };
    });
    const element = el(
      'div',
      { class: 'decision-form' },
      ...(named ? [] : [field('Name', inputs.name, 'Lower-case letters, digits, - and _.')]),
      el('fieldset', { class: 'fwa-field' }, el('legend', { class: 'fwa-field-label' }, 'Asked at'), ...points.map(({ point, box }) => el('label', {}, box, ` ${point}`))),
      field('Tools', inputs.tools, 'Names or globs; empty: every tool.'),
      field('Service', inputs.service),
      field('Question', inputs.instructions),
      field('What "yes" means', inputs.yes),
      field('What "no" means', inputs.no),
      field('What a "yes" tells the model', inputs.onYes, 'Before an action a "yes" denies it with this reason; after one it adds this to the context.'),
      field('Yes at least', inputs.yesAtLeast),
      field('No at most', inputs.noAtMost),
      field('Mode', inputs.mode),
    );
    const read = (): client.DecisionHookDraft => ({
      name: inputs.name.value,
      points: points.filter(({ box }) => box.checked).map(({ point }) => point),
      tools: inputs.tools.value,
      service: inputs.service.value,
      instructions: inputs.instructions.value,
      yes: inputs.yes.value,
      no: inputs.no.value,
      onYes: inputs.onYes.value,
      yesAtLeast: inputs.yesAtLeast.value,
      noAtMost: inputs.noAtMost.value,
      mode: inputs.mode.value,
    });
    return { element, read };
  }

  private hookCard(decisions: client.DecisionsView, hook: client.DecisionHookView): HTMLElement {
    const name = hook.spec.name;
    const badge = statusBadge(hook.on ? (hook.spec.mode.kind === 'Shadow' ? 'Shadow' : 'Acts') : 'Off', hook.on ? (hook.spec.mode.kind === 'Shadow' ? 'info' : 'success') : 'neutral');
    const origin = hook.origin === 'Configured' ? 'As configured' : hook.origin === 'Changed' ? 'Changed in this session' : 'Written in this session';
    const edit = this.form(decisions, client.decisionHookDraft(hook.spec), true);
    const save = (): void => {
      const spec = client.decisionHookFromDraft(edit.read(), some(hook.spec));
      if (!spec.ok) this.say(spec.error);
      else void this.change({ kind: 'Set', hook: spec.value }, `Hook "${name}" changed`);
    };
    const actions: HTMLElement[] = [button('Save', { variant: 'primary', onClick: save })];
    if (hook.origin === 'Written') actions.push(button('Remove', { variant: 'danger', onClick: () => void this.change({ kind: 'Remove', hook: name }, `Hook "${name}" removed`) }));
    else {
      actions.push(
        hook.on
          ? button('Turn off', { onClick: () => void this.change({ kind: 'Off', hook: name }, `Hook "${name}" turned off`) })
          : button('Turn on', { onClick: () => void this.change({ kind: 'On', hook: name }, `Hook "${name}" turned on`) }),
      );
      if (hook.origin === 'Changed') actions.push(button('Put back as configured', { onClick: () => void this.change({ kind: 'Remove', hook: name }, `Hook "${name}" is as configured again`) }));
    }
    return el(
      'section',
      { class: 'decision-card', 'aria-label': `Hook ${name}` },
      el('h3', {}, name, ' ', badge),
      el('p', { class: 'view-note' }, origin, ' · ', client.describeDecisionHook(hook)),
      el('details', {}, el('summary', {}, 'Change'), edit.element, el('div', { class: 'decision-actions' }, ...actions)),
    );
  }

  private judgeCard(decisions: client.DecisionsView): HTMLElement {
    const draft = client.decideFirstDraft(decisions.judge.current);
    const service = select(draft.service, [{ value: '', label: 'None: the judge model decides alone' }, ...decisions.services.map((one) => ({ value: one.name, label: `${one.name} (${one.model})` }))]);
    const pass = input(draft.passAtLeast, { inputmode: 'decimal' });
    const fail = input(draft.failAtMost, { inputmode: 'decimal' });
    const mode = select(draft.mode, MODES);
    const save = (): void => {
      const first = client.decideFirstFromDraft({ service: service.value, passAtLeast: pass.value, failAtMost: fail.value, mode: mode.value });
      if (!first.ok) this.say(first.error);
      else void this.change({ kind: 'Judge', decideFirst: some(first.value) }, 'The judge setting changed');
    };
    const actions: HTMLElement[] = [button('Save', { variant: 'primary', onClick: save })];
    if (decisions.settings.judge.kind === 'Some') actions.push(button('Put back as configured', { onClick: () => void this.change({ kind: 'Judge', decideFirst: none }, 'The judge is as configured again') }));
    return el(
      'section',
      { class: 'decision-card', 'aria-label': 'Acceptance judge' },
      el('h3', {}, 'Acceptance judge'),
      el('p', { class: 'view-note' }, `Now ${client.describeDecideFirst(decisions.judge.current)}; configured: ${client.describeDecideFirst(decisions.judge.configured)}.`),
      el('details', {}, el('summary', {}, 'Change'), el('div', { class: 'decision-form' }, field('Ask first', service), field('Pass at least', pass), field('Fail at most', fail), field('Mode', mode)), el('div', { class: 'decision-actions' }, ...actions)),
    );
  }

  private addCard(decisions: client.DecisionsView): HTMLElement {
    const [first] = decisions.services;
    const blank: client.DecisionHookDraft = { name: '', points: ['BeforeToolCall'], tools: '', service: first?.name ?? '', instructions: '', yes: '', no: '', onYes: '', yesAtLeast: '0.9', noAtMost: '0.1', mode: 'shadow' };
    const form = this.form(decisions, blank, false);
    const add = (): void => {
      const spec = client.decisionHookFromDraft(form.read(), none);
      if (!spec.ok) this.say(spec.error);
      else void this.change({ kind: 'Add', hook: spec.value }, `Hook "${spec.value.name}" added`);
    };
    return el(
      'section',
      { class: 'decision-card', 'aria-label': 'A question of your own' },
      el('h3', {}, 'A question of your own'),
      el('p', { class: 'view-note' }, 'A yes/no question put to a decision service at the points you choose. Start in Shadow to see how it answers before it acts.'),
      el('details', {}, el('summary', {}, 'Write one'), form.element, el('div', { class: 'decision-actions' }, button('Add', { variant: 'primary', onClick: add }))),
    );
  }
}
