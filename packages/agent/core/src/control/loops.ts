// Loop checks (R4 to R6, 26.2): a pure function over fingerprints reduced from
// the event log. Each pattern has two thresholds: warn, then stop (D46).

import type { Sha256, WorkspacePath } from '../base/brand.ts';
import type { LoopChecks, LoopPattern, LoopThreshold } from '../domain/params.ts';
import type { Fingerprint, LoopState } from '../agent/state.ts';
import { isNonEmpty } from '../base/result.ts';
import type { NonEmptyArray } from '../base/result.ts';

export interface LoopFinding {
  readonly pattern: LoopPattern;
  readonly count: number;
  readonly detail: string;
}

export const emptyLoopState: LoopState = {
  window: [],
  roundsWithoutProgress: 0,
  progressThisRound: false,
  warned: [],
  edits: [],
  polls: [],
  failedBriefs: [],
};

function sameCall(a: Fingerprint, b: Fingerprint): boolean {
  return a.tool === b.tool && a.args === b.args && a.result === b.result;
}

/** Adds one finished call to the loop state. */
export function recordCall(state: LoopState, checks: LoopChecks, fingerprint: Fingerprint, changed: boolean): LoopState {
  if (fingerprint.polling) {
    // A polling tool's results legitimately repeat: it is counted against its own bound, not the patterns.
    const before = state.polls.find((entry) => entry.tool === fingerprint.tool);
    const others = state.polls.filter((entry) => entry.tool !== fingerprint.tool);
    return { ...state, progressThisRound: true, polls: [...others, { tool: fingerprint.tool, count: (before === undefined ? 0 : before.count) + 1 }] };
  }
  const seenBefore = state.window.some((earlier) => sameCall(earlier, fingerprint));
  const window = [...state.window, fingerprint].slice(-checks.window);
  return { ...state, window, progressThisRound: state.progressThisRound || changed || !seenBefore };
}

/** Notes a file's new content hash, keeping the recent few per path. */
export function recordEdit(state: LoopState, checks: LoopChecks, path: WorkspacePath, hash: Sha256): LoopState {
  const existing = state.edits.find((entry) => entry.path === path);
  const hashes = [...(existing === undefined ? [] : existing.hashes), hash].slice(-checks.window);
  const others = state.edits.filter((entry) => entry.path !== path);
  return { ...state, edits: [...others, { path, hashes }].slice(-checks.window) };
}

/** Closes a model round: counts it as progress or not, for the no-progress pattern. */
export function closeRound(state: LoopState): LoopState {
  return {
    ...state,
    roundsWithoutProgress: state.progressThisRound ? 0 : state.roundsWithoutProgress + 1,
    progressThisRound: false,
  };
}

function identicalCalls(window: readonly Fingerprint[]): LoopFinding {
  const last = window[window.length - 1];
  if (last === undefined) return { pattern: 'IdenticalCall', count: 0, detail: '' };
  let count = 0;
  for (let i = window.length - 1; i >= 0; i--) {
    const item = window[i];
    if (item === undefined || !sameCall(item, last)) break;
    count++;
  }
  return { pattern: 'IdenticalCall', count, detail: `${last.tool} with the same arguments and the same result` };
}

function cycles(window: readonly Fingerprint[]): LoopFinding {
  let best = 0;
  let detail = '';
  const n = window.length;
  for (let length = 2; length * 2 <= n; length++) {
    // Count how many times the last `length` calls repeat back to back at the tail.
    let repeats = 1;
    for (;;) {
      const start = n - length * (repeats + 1);
      if (start < 0) break;
      let equal = true;
      for (let k = 0; k < length; k++) {
        const a = window[start + k];
        const b = window[n - length + k];
        if (a === undefined || b === undefined || !sameCall(a, b)) {
          equal = false;
          break;
        }
      }
      if (!equal) break;
      repeats++;
    }
    // A run of one repeated call is the identical-call pattern, not a cycle.
    const tail = window.slice(n - length);
    const first = tail[0];
    const distinct = first !== undefined && tail.some((item) => !sameCall(item, first));
    if (distinct && repeats > best) {
      best = repeats;
      detail = tail.map((item) => item.tool).join(' → ');
    }
  }
  return { pattern: 'Cycle', count: best, detail: `the sequence ${detail} repeats` };
}

function repeatedFailures(window: readonly Fingerprint[]): LoopFinding {
  let best = 0;
  let detail = '';
  for (const item of window) {
    if (item.ok) continue;
    const count = window.filter((other) => !other.ok && other.tool === item.tool && other.result === item.result).length;
    if (count > best) {
      best = count;
      detail = `${item.tool} keeps failing the same way`;
    }
  }
  return { pattern: 'RepeatedFailure', count: best, detail };
}

function revertingEdits(state: LoopState): LoopFinding {
  let best = 0;
  let detail = '';
  for (const entry of state.edits) {
    let returns = 0;
    for (let i = 2; i < entry.hashes.length; i++) {
      const current = entry.hashes[i];
      const previous = entry.hashes[i - 1];
      if (current === undefined || previous === undefined) continue;
      if (current !== previous && entry.hashes.slice(0, i - 1).includes(current)) returns++;
    }
    if (returns > best) {
      best = returns;
      detail = `${entry.path} keeps returning to earlier content`;
    }
  }
  return { pattern: 'EditReverting', count: best, detail };
}

function repeatedSpawns(state: LoopState): LoopFinding {
  let best = 0;
  for (const hash of state.failedBriefs) {
    const count = state.failedBriefs.filter((other) => other === hash).length;
    if (count > best) best = count;
  }
  return { pattern: 'RepeatedSpawn', count: best, detail: 'the same brief is spawned again after failing' };
}

export function thresholdFor(checks: LoopChecks, pattern: LoopPattern): LoopThreshold {
  switch (pattern) {
    case 'IdenticalCall':
      return checks.identicalCall;
    case 'Cycle':
      return checks.cycle;
    case 'NoProgress':
      return checks.noProgress;
    case 'RepeatedFailure':
      return checks.repeatedFailure;
    case 'EditReverting':
      return checks.editReverting;
    case 'RepeatedSpawn':
      return checks.repeatedSpawn;
  }
}

/** Every pattern's current count. The caller compares with the thresholds. */
export function findLoops(state: LoopState): readonly LoopFinding[] {
  return [
    identicalCalls(state.window),
    cycles(state.window),
    {
      pattern: 'NoProgress',
      count: state.roundsWithoutProgress,
      detail: 'consecutive rounds changed no file and produced no new result',
    },
    repeatedFailures(state.window),
    revertingEdits(state),
    repeatedSpawns(state),
  ];
}

export type LoopVerdict =
  | { readonly kind: 'Clear' }
  | { readonly kind: 'Warn'; readonly findings: NonEmptyArray<LoopFinding> }
  | { readonly kind: 'Stop'; readonly finding: LoopFinding };

/** R5: stop at the second threshold; warn once per pattern per user turn at the first. */
export function judgeLoops(state: LoopState, checks: LoopChecks): LoopVerdict {
  const findings = findLoops(state);
  for (const finding of findings) {
    if (finding.count >= thresholdFor(checks, finding.pattern).stop) return { kind: 'Stop', finding };
  }
  const warnings = findings.filter(
    (finding) => finding.count >= thresholdFor(checks, finding.pattern).warn && !state.warned.includes(finding.pattern),
  );
  return isNonEmpty(warnings) ? { kind: 'Warn', findings: warnings } : { kind: 'Clear' };
}
