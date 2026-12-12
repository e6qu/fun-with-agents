// Upgrades of stored agent events, and of agent messages, from one wire
// version to the next (X16), for the chain in `domain.ts`. Each takes the JSON
// text at version N and gives the text at N + 1. Events of other conversations
// (a workflow's, the directory's) share the version number and pass through
// unchanged: no kind below is theirs.
//
// An upgrade only adds what is missing, so text already at the later version
// passes through it unchanged. That lets text that records no version (a
// mailbox entry, a regression case) be read as the oldest and upgraded.
//
// Each is given JSON text (`upgradeText` in `domain.ts` reads it first). Where
// the text is not the structure an upgrade changes, the upgrade leaves it as it
// is, and the codec that reads the upgraded text reports what is wrong.

type Bag = { readonly [key: string]: unknown };

function isBag(value: unknown): value is Bag {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function withEmpty(value: Bag, keys: readonly string[]): Bag {
  const added: { [key: string]: unknown } = {};
  for (const key of keys) if (!(key in value)) added[key] = [];
  return { ...value, ...added };
}

/**
 * Version 4 to 5 (30.3, PJ3, PJ5): a user message and a successful call
 * carry the images they showed the model, a successful call says which file
 * content it showed the agent, and an agent's state holds what it has read.
 * A log written before had none of these.
 */
export function addImagesAndReads(text: string): string {
  const event: unknown = JSON.parse(text);
  if (!isBag(event)) return text;
  switch (event['kind']) {
    case 'user_message':
      return JSON.stringify(withEmpty(event, ['images']));
    case 'tool_result': {
      const outcome = event['outcome'];
      return isBag(outcome) && outcome['kind'] === 'Succeeded' ? JSON.stringify({ ...event, outcome: withEmpty(outcome, ['seen', 'images']) }) : text;
    }
    case 'checkpoint': {
      const state = event['state'];
      return isBag(state) ? JSON.stringify({ ...event, state: withDeliveryImages(withEmpty(state, ['files'])) }) : text;
    }
    default:
      return text;
  }
}

/**
 * A user message held for its hooks (26.4) is a `Deliver` inside the state, in
 * its asides or what it awaits. From version 5 it carries the message's images
 * too; one held before had none.
 */
function withDeliveryImages(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withDeliveryImages);
  if (!isBag(value)) return value;
  const inner = Object.fromEntries(Object.entries(value).map(([key, item]) => [key, withDeliveryImages(item)]));
  return inner['kind'] === 'Deliver' ? withEmpty(inner, ['images']) : inner;
}

/** Version 4 to 5 of an agent message (PJ3): a user message carries the images given with it. */
export function addMessageImages(text: string): string {
  const message: unknown = JSON.parse(text);
  if (!isBag(message) || message['kind'] !== 'UserMessage') return text;
  return JSON.stringify(withEmpty(message, ['images']));
}

/**
 * Version 4 to 5 of an effect waiting in an outbox (PJ5): a request to write
 * or edit a file carries the read check it is made under. One stored before
 * then was made with none, which is what `Unguarded` says.
 */
export function addWriteGuards(text: string): string {
  const effect: unknown = JSON.parse(text);
  if (!isBag(effect)) return text;
  const body = effect['body'];
  if (!isBag(body) || body['kind'] !== 'WorkspaceOp') return text;
  const op = body['op'];
  if (!isBag(op) || op['kind'] !== 'Fs') return text;
  const request = op['request'];
  if (!isBag(request) || (request['kind'] !== 'Write' && request['kind'] !== 'Edit') || 'guard' in request) return text;
  return JSON.stringify({ ...effect, body: { ...body, op: { ...op, request: { ...request, guard: { kind: 'Unguarded' } } } } });
}

/** What a hook asked before version 9 is given: it recorded nothing its request was built from. */
const UNRECORDED_ASK = { kind: 'Unrecorded' };

/** `value` with `asked` added to every hook gate in it that has none. */
function withUnrecordedAsks(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withUnrecordedAsks);
  if (!isBag(value)) return value;
  const inner = Object.fromEntries(Object.entries(value).map(([key, item]) => [key, withUnrecordedAsks(item)]));
  const isGate = 'effect' in inner && 'current' in inner && 'rest' in inner && 'event' in inner;
  return isGate && !('asked' in inner) ? { ...inner, asked: UNRECORDED_ASK } : inner;
}

/**
 * Version 8 to 9 (8.6, 26.4, 27.7): a hook's ask records what its request was
 * built from (`asked`: the command hook's layer, the decision hooks asked
 * alongside), in the `hook_call` event and in each gate a checkpoint's state
 * holds, so a restart asks the hook again as it was. One logged before
 * recorded none, which is what `Unrecorded` says: its request is built from
 * the state at the restart, as it was then.
 */
export function addHookAsks(text: string): string {
  const event: unknown = JSON.parse(text);
  if (!isBag(event)) return text;
  switch (event['kind']) {
    case 'hook_call':
      return 'asked' in event ? text : JSON.stringify({ ...event, asked: UNRECORDED_ASK });
    case 'checkpoint':
      return text.includes('"current"') ? JSON.stringify({ ...event, state: withUnrecordedAsks(event['state']) }) : text;
    default:
      return text;
  }
}

/**
 * Version 9 to 10 (R1): an agent's state holds the model calls not yet answered, each with the model it
 * was sent to, so that an answer is priced at that model's rates. A checkpoint written before holds the
 * one its phase awaits, sent to the agent's model then; no other could still be answered by the time a
 * build that reads this version has started, since a restart re-sends what was awaited (8.6).
 */
export function addModelCalls(text: string): string {
  const event: unknown = JSON.parse(text);
  if (!isBag(event) || event['kind'] !== 'checkpoint') return text;
  const state = event['state'];
  if (!isBag(state) || 'modelCalls' in state) return text;
  const phase = state['phase'];
  if (!isBag(phase)) return text;
  const awaited = phase['kind'] === 'AwaitingModel' || phase['kind'] === 'Compacting' ? [{ effect: phase['effect'], model: state['model'] }] : [];
  return JSON.stringify({ ...event, state: { ...state, modelCalls: awaited } });
}

/**
 * Version 11 gives a model call the tools loaded when it was decided (8.6). A call an older build left
 * waiting is awaited, so a restart reports it in `Resumed` and the core issues it again with the tools
 * it has loaded; the call as read is never performed, and the empty list is never offered to a model.
 */
export function addCallTools(text: string): string {
  const effect: unknown = JSON.parse(text);
  if (!isBag(effect)) return text;
  const body = effect['body'];
  if (!isBag(body) || body['kind'] !== 'CallModel' || 'tools' in body) return text;
  return JSON.stringify({ ...effect, body: { ...body, tools: [] } });
}
