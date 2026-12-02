// The line `chat` prints after each turn: the tokens the turn's model calls
// used and what they cost, then the same for the whole session. Both come from
// the usage the log records (`modelSpend`), at the price of the model each
// call went to, so a session that is reopened goes on from the same totals.

import { addSpend, modelSpend, NO_MODEL_SPEND } from '@fwa/runtime';
import type { ModelSpend, Session } from '@fwa/runtime';

/** What every agent of the session has used so far: a child's calls are paid for like the main agent's. */
export function sessionSpend(session: Session): ModelSpend {
  return session.agentIds().reduce((total, agent) => addSpend(total, modelSpend(session.read(agent, 0, Number.MAX_SAFE_INTEGER))), NO_MODEL_SPEND);
}

function since(now: ModelSpend, before: ModelSpend): ModelSpend {
  return { input: now.input - before.input, output: now.output - before.output, cacheRead: now.cacheRead - before.cacheRead, cacheWrite: now.cacheWrite - before.cacheWrite, cost: now.cost - before.cost };
}

/** Dollars, from millionths of one, to the cent's hundredth: small turns cost less than a cent. */
function dollars(micro: number): string {
  return `$${(micro / 1_000_000).toFixed(4)}`;
}

function described(spend: ModelSpend): string {
  const cached = spend.cacheRead + spend.cacheWrite > 0 ? `, ${spend.cacheRead} cache read, ${spend.cacheWrite} cache write` : '';
  return `${spend.input} in, ${spend.output} out${cached} tokens, ${dollars(spend.cost)}`;
}

export function costLine(before: ModelSpend, now: ModelSpend): string {
  return `# turn: ${described(since(now, before))}; session: ${described(now)}`;
}
