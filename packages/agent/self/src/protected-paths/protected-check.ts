// What CI says about a pull request and the protected paths (18.4, X8). Pure:
// the facts about the pull request in, the verdict out. `scripts/check-protected-paths.ts`
// gathers the facts and acts on the verdict.
//
// A pull request the agent's own account opened may change only what the agent
// may write (the agent-writable list, less the protected paths): anything else
// fails it. Anyone else's pull request that touches a protected path is
// labelled and needs the owner, as before.

import type { ProtectedEntry } from './protected-paths.ts';
import type { WritableEntry } from './agent-writable.ts';
import { describeNotWritable, notAgentWritable, protectedAmong } from './protected.ts';
import type { NotWritable, PathChange, ProtectedTouch } from './protected.ts';

/** The two lists CI reads, both from the base branch. */
export interface ProtectionLists {
  readonly protectedPaths: readonly ProtectedEntry[];
  readonly writable: readonly WritableEntry[];
}

/** The label a pull request touching a protected path is given. */
export const NEEDS_OWNER_LABEL = 'needs-owner';

export interface PullRequestFacts {
  /** Every path the pull request changes, and how: a renamed file is its old path removed and its new path added. */
  readonly changed: readonly PathChange[];
  /** How many files the repository host listed, and how many it says the pull request changes. */
  readonly listedFiles: number;
  readonly expectedFiles: number;
  /** The account that opened the pull request, and the account that owns the repository. */
  readonly author: string;
  readonly owner: string;
  /** The account the agent opens its pull requests as, if it has one. A pull request it opened is the agent's, whatever it says. */
  readonly agentAccount: AgentAccount;
}

/**
 * Whether the agent opens pull requests, and as whom. `None` is a choice made
 * where the check is run, never what an unset value turns into: with it, every
 * pull request is a person's, and one touching a protected path needs the owner.
 */
export type AgentAccount = { readonly kind: 'None' } | { readonly kind: 'Account'; readonly login: string };

/** Why `account` cannot be the agent's, or nothing when it can. The agent's account is never the owner's (18.4). */
export function agentAccountProblem(account: AgentAccount, owner: string): string | undefined {
  if (account.kind === 'None') return undefined;
  if (account.login === '') return 'the agent account is empty: name the account the agent opens pull requests as, or say it has none';
  if (sameAccount(account.login, owner)) return `the agent account ${account.login} is the owner's: the agent's pull requests must come from another account`;
  return undefined;
}

export type OwnerVerdict =
  | { readonly kind: 'Clear' }
  /** `byOwner`: the owner opened it, so the owner has already decided to make the change. */
  | { readonly kind: 'NeedsOwner'; readonly touched: readonly ProtectedTouch[]; readonly byOwner: boolean }
  /** The agent's account opened it, and it changes paths the agent may not write (X12): it fails, and is labelled. */
  | { readonly kind: 'AgentOutsideWritable'; readonly paths: readonly NotWritable[] }
  /**
   * The host listed a number of files other than the pull request changes: fewer, so a protected path may be among
   * the ones not seen, or more, so the pull request changed while it was checked and the list is of another commit.
   */
  | { readonly kind: 'Incomplete'; readonly listed: number; readonly expected: number };

/** Account names on the repository host differ only by case when they are the same account. An empty name is nobody. */
function sameAccount(a: string, b: string): boolean {
  return a !== '' && a.toLowerCase() === b.toLowerCase();
}

export function ownerVerdict(lists: ProtectionLists, facts: PullRequestFacts): OwnerVerdict {
  // Checked first: a list known to be short proves nothing about the paths missing from it.
  if (facts.listedFiles !== facts.expectedFiles) return { kind: 'Incomplete', listed: facts.listedFiles, expected: facts.expectedFiles };
  if (facts.agentAccount.kind === 'Account' && sameAccount(facts.author, facts.agentAccount.login)) {
    const outside = notAgentWritable(lists.writable, lists.protectedPaths, facts.changed);
    return outside.length === 0 ? { kind: 'Clear' } : { kind: 'AgentOutsideWritable', paths: outside };
  }
  const touched = protectedAmong(
    lists.protectedPaths,
    facts.changed.map((file) => file.path),
  );
  if (touched.length === 0) return { kind: 'Clear' };
  return { kind: 'NeedsOwner', touched, byOwner: sameAccount(facts.author, facts.owner) };
}

/**
 * Whether the check passes. Anything touching a protected path that the owner
 * did not open fails: only the owner can merge over it. The agent's pull
 * request that changes anything it may not write fails too.
 */
export function verdictPasses(verdict: OwnerVerdict): boolean {
  return verdict.kind === 'Clear' || (verdict.kind === 'NeedsOwner' && verdict.byOwner);
}

/** Whether the pull request gets the label. The owner's own pull request is labelled too: the label says what it touches, not who may merge. */
export function verdictLabels(verdict: OwnerVerdict): boolean {
  return verdict.kind !== 'Clear';
}

/** The verdict in words, for the check's output. */
export function describeVerdict(verdict: OwnerVerdict): string {
  switch (verdict.kind) {
    case 'Clear':
      return 'No protected path is touched.';
    case 'Incomplete':
      return verdict.listed < verdict.expected
        ? `The repository host listed ${String(verdict.listed)} changed file(s) of ${String(verdict.expected)}. A protected path may be among the rest, so this pull request needs the owner.`
        : `The repository host listed ${String(verdict.listed)} changed file(s), more than the ${String(verdict.expected)} the pull request had when this check started: it changed while it was checked, so the list is not of the commit this run is for. The run for the newer commit checks it again; until then this pull request needs the owner.`;
    case 'AgentOutsideWritable': {
      const lines = verdict.paths.map((path) => `- ${path.path} (${describeNotWritable(path)})`);
      return [
        `The agent's account opened this pull request, and it changes ${String(lines.length)} path(s) the agent may not write (18.4, X12). This check fails: the agent records such a change as a report with a suggested diff, for the owner.`,
        ...lines,
      ].join('\n');
    }
    case 'NeedsOwner': {
      const lines = verdict.touched.map((touch) => `- ${touch.path} (${touch.covers.join(', ')})`);
      const head = verdict.byOwner
        ? `This pull request touches ${String(lines.length)} protected path(s). The owner opened it.`
        : `This pull request touches ${String(lines.length)} protected path(s) and needs the owner (18.4). This check fails until the owner decides.`;
      return [head, ...lines].join('\n');
    }
  }
}
