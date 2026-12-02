// Upgrades of stored agent events, and of agent messages, from one wire
// version to the next (X16). Each takes the JSON text at version N and gives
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
 * Version 1 to 2 (30.3, PJ3, PJ5): a user message and a successful call
 * carry the images they showed the model, a successful call says which file
 * content it showed the agent, and an agent's state holds what it has read.
 * A log written before had none of these.
 */
export function upgradeEventFrom1(text: string): string {
  const event = bag(JSON.parse(text), 'event');
  switch (event['kind']) {
    case 'user_message':
      return JSON.stringify(withEmpty(event, ['images']));
    case 'tool_result': {
      const outcome = bag(event['outcome'], 'outcome');
      return outcome['kind'] === 'Succeeded' ? JSON.stringify({ ...event, outcome: withEmpty(outcome, ['seen', 'images']) }) : text;
    }
    case 'checkpoint':
      return JSON.stringify({ ...event, state: withEmpty(bag(event['state'], 'state'), ['files']) });
    default:
      return text;
  }
}

/** Version 1 to 2 of an agent message (PJ3): a user message carries the images given with it. */
export function upgradeMessageFrom1(text: string): string {
  const message = bag(JSON.parse(text), 'message');
  if (message['kind'] !== 'UserMessage') return text;
  return JSON.stringify(withEmpty(message, ['images']));
}
