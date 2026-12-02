// The regression layer's decision (17.1). The replay itself, folding a recorded
// log to the position of a bug and applying the message that reproduced it,
// runs in the revision under evaluation (`packages/evals/evals/src/drivers/replay-driver.ts`);
// what the core is expected to do stays here, with the graders.
// Replaying is the failing test of 18.1; a fixed bug stays fixed while its case passes.

import type { Result } from '@fwa/core';
import type { Outcome } from './types.ts';

/** A case passes when the core did not fault and produced exactly the expected kinds of events, in order. */
export function decideReplay(expect: readonly string[], replayed: Result<readonly string[], string>): Outcome {
  if (!replayed.ok) return { kind: 'Failed', reasons: [{ kind: 'ReplayFailed', detail: replayed.error }] };
  const same = replayed.value.length === expect.length && replayed.value.every((kind, index) => kind === expect[index]);
  if (same) return { kind: 'Solved' };
  // As with every grader, the detail says what happened and not what was expected.
  return { kind: 'Failed', reasons: [{ kind: 'ReplayFailed', detail: `the core did not produce the expected events; it produced ${replayed.value.join(', ') || 'none'}` }] };
}
