import type { StartRealm } from '@fwa/runtime';

// A host can run many conversations in one process. Charge a slot from the
// start of the handshake until transport close, including failed launches.
export class SandboxCapacity {
  private used = 0;
  private readonly limit: number;
  constructor(limit: number) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1024) throw new Error('FWA_SANDBOX_LIMIT must be 1 to 1024');
    this.limit = limit;
  }

  wrap(start: StartRealm): StartRealm {
    return events => {
      if (this.used >= this.limit) throw new Error('sandbox capacity exhausted, retry after a workspace becomes idle');
      this.used++;
      let held = true;
      const release = () => {
        if (!held) return;
        this.used--;
        held = false;
      };
      try {
        return start({
          line: events.line,
          ended: detail => { release(); events.ended(detail); },
        });
      } catch (error) {
        release();
        throw error;
      }
    };
  }
}

// CLI sessions share process.env. An embedding can give separate hosts their
// own limits by supplying separate environment objects.
const pools = new WeakMap<object, SandboxCapacity>();

export function capacityFor(environment: Readonly<Record<string, string | undefined>>) {
  const prior = pools.get(environment);
  if (prior) return prior;
  const pool = new SandboxCapacity(Number(environment['FWA_SANDBOX_LIMIT'] ?? 16));
  pools.set(environment, pool);
  return pool;
}
