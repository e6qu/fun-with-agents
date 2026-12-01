// How a conformance test reaches the suites that run inside a Worker: the
// Worker's entry registers them here, and this puts `fwaConformance` on the
// Worker's global, where Playwright can call it. Each case is run by its full
// name, one call at a time, so that the test runner reports every case.

import type { ConformanceCase } from '@fwa/runtime/conformance';

export interface ConformanceHooks {
  /** Every case registered so far, as `<implementation>: <case>`. */
  readonly names: () => string[];
  /** Runs one case. Empty when it passed; otherwise what it threw, with the stack. */
  readonly run: (name: string) => Promise<string>;
}

/** Puts the hooks on this Worker's global. Returns how a suite is registered. */
export function installConformance(): (implementation: string, cases: readonly ConformanceCase[]) => void {
  const cases = new Map<string, ConformanceCase['run']>();
  const hooks: ConformanceHooks = {
    names: () => [...cases.keys()],
    run: async (name) => {
      const run = cases.get(name);
      if (run === undefined) return `there is no case named "${name}" in this Worker`;
      try {
        await run();
        return '';
      } catch (cause) {
        return cause instanceof Error ? `${cause.message}\n${cause.stack ?? ''}` : String(cause);
      }
    },
  };
  Object.defineProperty(globalThis, 'fwaConformance', { value: hooks });
  return (implementation, suite) => {
    for (const one of suite) cases.set(`${implementation}: ${one.name}`, one.run);
  };
}
