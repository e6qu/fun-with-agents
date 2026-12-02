// Which span each effect in flight is running in (OB2). The session writes an
// effect's span here when it starts and removes it when it ends; what sends a
// request on the effect's behalf, such as the egress relay's client, reads it
// to carry the trace on. Only in memory: a trace does not outlive its process.

import { formatTraceparent, none, some } from '@fwa/core';
import type { EgressCaller, Option, TraceContext } from '@fwa/core';

export class TraceBook {
  private readonly open = new Map<string, TraceContext>();

  /** `key` is an effect's id, or a running program's execution id. */
  put(key: string, trace: TraceContext): void {
    this.open.set(key, trace);
  }

  drop(key: string): void {
    this.open.delete(key);
  }

  get(key: string): Option<TraceContext> {
    const found = this.open.get(key);
    return found === undefined ? none : some(found);
  }

  /** The span the request of this caller is made in. */
  of(caller: EgressCaller): Option<TraceContext> {
    return this.get(caller.kind === 'Sandbox' ? caller.execution : caller.effect);
  }

  /** The same as a `traceparent` header value. */
  traceparentOf(caller: EgressCaller): Option<string> {
    const trace = this.of(caller);
    return trace.kind === 'Some' ? some(formatTraceparent(trace.value)) : none;
  }
}
