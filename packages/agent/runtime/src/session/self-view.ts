// What an agent's own `self_config`, `self_state` and `self_events` show of
// the session's decisions (27.4, L5). A hook's question is never shown: an
// agent that could read it could write to it (H1). Nor are the numbers a
// decision is made by: the probability each answer had, the thresholds, the
// limit on the state and the hook's budget. An agent that read the
// probability its call got could change the call a little at a time until it
// fell below the threshold (D4.3); one that read the limit could pad its call
// past it. What a decision did reaches the agent anyway, as a denial, added
// context or a stopped turn.

const NOT_SHOWN = '[not shown]';

type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };
type JsonObject = { readonly [key: string]: Json };

function isObject(value: Json | undefined): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parsed(text: string): Json {
  return JSON.parse(text) as Json;
}

/** A decision hook as written (27.4), its numbers not shown. Its question is hidden before it is encoded. */
function hookShown(hook: Json): Json {
  return isObject(hook) ? { ...hook, thresholds: NOT_SHOWN, budget: NOT_SHOWN } : hook;
}

/** A judge's `decideFirst` (27.5), its thresholds not shown. */
function decideFirstShown(decideFirst: Json | undefined): Json {
  if (!isObject(decideFirst) || decideFirst['kind'] !== 'On') return decideFirst ?? null;
  return { ...decideFirst, passAtLeast: NOT_SHOWN, failAtMost: NOT_SHOWN };
}

/** The user's decision settings (27.7), as a state or a `decision_settings` event holds them. */
function settingsShown(settings: Json | undefined): Json {
  if (!isObject(settings)) return settings ?? null;
  const hooks = settings['hooks'];
  const judge = settings['judge'];
  return {
    ...settings,
    hooks: Array.isArray(hooks) ? hooks.map(hookShown) : (hooks ?? null),
    judge: isObject(judge) && judge['kind'] === 'Some' ? { ...judge, value: decideFirstShown(judge['value']) } : (judge ?? null),
  };
}

/** A decision's record (27.3) as an agent sees it: which point asked which service, and nothing of the answer. */
function recordShown(record: JsonObject): Json {
  return { use: record['use'] ?? null, service: record['service'] ?? null, answer: NOT_SHOWN };
}

function isDecisionRecord(value: JsonObject): boolean {
  return 'use' in value && 'outcome' in value && 'thresholds' in value && 'askedWith' in value;
}

/** Every decision record and report in a value, wherever the state keeps one, shown as `recordShown` shows it. */
function recordsShown(value: Json): Json {
  if (Array.isArray(value)) return value.map(recordsShown);
  if (!isObject(value)) return value;
  if (isDecisionRecord(value)) return recordShown(value);
  const out: { [key: string]: Json } = {};
  for (const [key, entry] of Object.entries(value)) out[key] = recordsShown(entry);
  // A hook's several questions (27.4): the outcome its rule made of them is an answer too.
  if (out['kind'] === 'Probed' && 'outcome' in out) out['outcome'] = NOT_SHOWN;
  return out;
}

/** The configuration as `self_config` shows it, from its JSON with hooks' questions already hidden. */
export function configShown(configJson: string): string {
  const config = parsed(configJson);
  if (!isObject(config)) throw new Error('the configuration is not an object');
  const hooks = config['hooks'];
  const decisions = config['decisions'];
  const judge = config['acceptanceJudge'];
  const services = isObject(decisions) ? decisions['services'] : undefined;
  return JSON.stringify({
    ...config,
    hooks: Array.isArray(hooks) ? hooks.map((hook) => (isObject(hook) && hook['kind'] === 'Decision' ? hookShown(hook) : hook)) : (hooks ?? null),
    ...(isObject(decisions)
      ? { decisions: { ...decisions, services: Array.isArray(services) ? services.map((service) => (isObject(service) ? { ...service, maxStateBytes: NOT_SHOWN } : service)) : (services ?? null) } }
      : {}),
    ...(isObject(judge) ? { acceptanceJudge: { ...judge, decideFirst: decideFirstShown(judge['decideFirst']) } } : {}),
  });
}

/** An agent's state as `self_state` shows it, from its JSON with hooks' questions already hidden. */
export function stateShown(stateJson: string): string {
  const state = recordsShown(parsed(stateJson));
  if (!isObject(state)) throw new Error('the state is not an object');
  return JSON.stringify({ ...state, decisionSettings: settingsShown(state['decisionSettings']) });
}

/** An event as `self_events` shows it, from its JSON with hooks' questions already hidden. Events without decisions in them are returned as they are. */
export function eventShown(eventJson: string): string {
  const event = parsed(eventJson);
  if (!isObject(event)) return eventJson;
  if (event['kind'] === 'decision_settings') return JSON.stringify({ ...event, settings: settingsShown(event['settings']) });
  // A `decision` event, and the hooks asked ahead that a verdict carries (27.4).
  return eventJson.includes('"askedWith"') ? JSON.stringify(recordsShown(event)) : eventJson;
}
