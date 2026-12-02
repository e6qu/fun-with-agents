// Budgets (design 24.5, E9). Checked before sending.
//
// A request is denied when sending it would exceed what is known beforehand
// (one more request, the bytes of the request itself) or when a budget has
// already been exceeded by what was learned afterwards (response bytes, spend).
// A role with no configured budget is allowed nothing.

import { none, some } from '@fwa/core';
import type { EgressBudget, EgressBudgets, EgressDenial, EgressRecord, EgressUsage, Option, RoleName } from '@fwa/core';

export const ZERO_USAGE: EgressUsage = { requests: 0, bytes: 0, spend: 0 };

export function addUsage(a: EgressUsage, b: EgressUsage): EgressUsage {
  return { requests: a.requests + b.requests, bytes: a.bytes + b.bytes, spend: a.spend + b.spend };
}

/**
 * What one hop's record counts against its role's budgets, as the proxy
 * charged it (E9): a hop that reached the transport is one request and its
 * bytes, however it ended (with a status, a transport failure, or a response
 * refused as too large). Only such a hop records request bytes, since every
 * request has at least its URL; one refused before sending records none.
 */
export function usageOfRecord(record: EgressRecord): EgressUsage {
  return { requests: record.requestBytes > 0 ? 1 : 0, bytes: record.requestBytes + record.responseBytes, spend: 0 };
}

/** The counters a decision is made against: the session's and the requesting role's. */
export interface UsageInScope {
  readonly session: EgressUsage;
  readonly role: EgressUsage;
}

type BudgetName = 'Requests' | 'Bytes' | 'Spend';

function exceeded(budget: EgressBudget, usage: EgressUsage, requestBytes: number): Option<BudgetName> {
  if (usage.requests + 1 > budget.requests) return some('Requests');
  if (usage.bytes + requestBytes > budget.bytes) return some('Bytes');
  if (usage.spend > budget.spend) return some('Spend');
  return none;
}

export function roleBudget(budgets: EgressBudgets, role: RoleName): Option<EgressBudget> {
  for (const entry of budgets.perRole) {
    if (entry.role === role) return some(entry.budget);
  }
  return none;
}

export function checkBudgets(
  budgets: EgressBudgets,
  role: RoleName,
  usage: UsageInScope,
  requestBytes: number,
): Option<EgressDenial> {
  const session = exceeded(budgets.perSession, usage.session, requestBytes);
  if (session.kind === 'Some') return some({ kind: 'BudgetExceeded', scope: 'Session', budget: session.value });
  const budget = roleBudget(budgets, role);
  if (budget.kind === 'None') return some({ kind: 'BudgetExceeded', scope: 'Role', budget: 'Requests' });
  const perRole = exceeded(budget.value, usage.role, requestBytes);
  if (perRole.kind === 'Some') return some({ kind: 'BudgetExceeded', scope: 'Role', budget: perRole.value });
  return none;
}
