// Egress usage rebuilt from the logs (E9, K9): requests, bytes and spend are
// states in the event log, so a session that is reopened continues against the
// same budgets instead of starting them again from zero.

import { usageCost } from '@fwa/core';
import type { RoleName } from '@fwa/core';
import { parseJson, wire } from '@fwa/codec';
import type { EgressUsage } from '@fwa/core';
import { actorSpec } from './actor-spec.ts';
import type { Config } from '../config/config.ts';
import type { Store } from '../ports/ports.ts';

export interface RecordedUsage {
  readonly session: EgressUsage;
  readonly perRole: readonly { readonly role: RoleName; readonly usage: EgressUsage }[];
}

export function recordedUsage(store: Store, config: Config): RecordedUsage {
  const perRole = new Map<RoleName, { requests: number; bytes: number; spend: number }>();
  const total = { requests: 0, bytes: 0, spend: 0 };
  for (const record of store.listActors()) {
    if (record.kind !== 'Agent') continue;
    const spec = parseJson(actorSpec, record.spec);
    if (!spec.ok) throw new Error(`actor "${record.id}": its stored spec does not parse at ${spec.error.path}`);
    const role: RoleName = spec.value.kind === 'Child' ? spec.value.brief.role.role : config.rootRole;
    const definition = config.roles.find((candidate) => candidate.name === role);
    const usage = perRole.get(role) ?? { requests: 0, bytes: 0, spend: 0 };
    perRole.set(role, usage);
    for (const stored of store.readEvents(record.id, 0, Number.MAX_SAFE_INTEGER)) {
      if (stored.kind !== 'egress_request' && stored.kind !== 'assistant_message') continue;
      const event = parseJson(wire.agentEvent, stored.body);
      if (!event.ok) throw new Error(`log of ${record.id}: event ${stored.seq} does not parse at ${event.error.path}`);
      if (event.value.kind === 'egress_request' && event.value.record.disposition.kind === 'Sent') {
        const bytes = event.value.record.requestBytes + event.value.record.responseBytes;
        usage.requests += 1;
        usage.bytes += bytes;
        total.requests += 1;
        total.bytes += bytes;
      } else if (event.value.kind === 'assistant_message' && definition !== undefined) {
        const cost = usageCost(event.value.message.usage, definition.model.pricing);
        usage.spend += cost;
        total.spend += cost;
      }
    }
  }
  return { session: total, perRole: [...perRole.entries()].map(([role, usage]) => ({ role, usage })) };
}
