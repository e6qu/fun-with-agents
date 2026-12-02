// Upgrades of stored agent events, and of agent messages, from one wire
// version to the next (X16), for the chain in `domain.ts`. Each takes the JSON text at version N and gives
// the text at N + 1. Events of other conversations (a workflow's, the
// directory's) share the version number and pass through unchanged: no kind
// below is theirs.
//
// An upgrade only adds what is missing, so text already at the later version
// passes through it unchanged. That lets text that records no version (a
// mailbox entry, a regression case) be read as the oldest and upgraded.

type Bag = { readonly [key: string]: unknown };

function bag(value: unknown, what: string): Bag {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`stored ${what} is not a structure`);
  return Object.fromEntries(Object.entries(value));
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
  const event = bag(JSON.parse(text), 'event');
  switch (event['kind']) {
    case 'user_message':
      return JSON.stringify(withEmpty(event, ['images']));
    case 'tool_result': {
      const outcome = bag(event['outcome'], 'outcome');
      return outcome['kind'] === 'Succeeded' ? JSON.stringify({ ...event, outcome: withEmpty(outcome, ['seen', 'images']) }) : text;
    }
    case 'checkpoint':
      return JSON.stringify({ ...event, state: withDeliveryImages(withEmpty(bag(event['state'], 'state'), ['files'])) });
    default:
      return text;
  }
}

/**
 * A user message held for its hooks (26.4) is a `Deliver` inside the state, in
 * its asides or what it awaits. It now carries the message's images too; one
 * held before had none.
 */
function withDeliveryImages(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withDeliveryImages);
  if (typeof value !== 'object' || value === null) return value;
  const inner = Object.fromEntries(Object.entries(bag(value, 'state')).map(([key, item]) => [key, withDeliveryImages(item)]));
  return inner['kind'] === 'Deliver' ? withEmpty(inner, ['images']) : inner;
}

/** Version 4 to 5 of an agent message (PJ3): a user message carries the images given with it. */
export function addMessageImages(text: string): string {
  const message = bag(JSON.parse(text), 'message');
  if (message['kind'] !== 'UserMessage') return text;
  return JSON.stringify(withEmpty(message, ['images']));
}

/**
 * Version 4 to 5 of an effect waiting in an outbox (PJ5): a request to write
 * or edit a file carries the read check it is made under. One stored before
 * then was made with none, which is what `Unguarded` says.
 */
export function addWriteGuards(text: string): string {
  const effect = bag(JSON.parse(text), 'effect');
  const body = bag(effect['body'], 'effect body');
  if (body['kind'] !== 'WorkspaceOp') return text;
  const op = bag(body['op'], 'workspace operation');
  if (op['kind'] !== 'Fs') return text;
  const request = bag(op['request'], 'file request');
  if ((request['kind'] !== 'Write' && request['kind'] !== 'Edit') || 'guard' in request) return text;
  return JSON.stringify({ ...effect, body: { ...body, op: { ...op, request: { ...request, guard: { kind: 'Unguarded' } } } } });
}
