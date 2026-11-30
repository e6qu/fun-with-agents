// What the browser tests read from the agent's Worker. The test entries put it
// on the Worker's global, where Playwright can call it; the shipped entry puts
// nothing there.

import { wire } from '@fwa/codec';
import type { ModelRequest } from '@fwa/core';
import { MAIN_AGENT } from '@fwa/runtime';
import type { Session } from '@fwa/runtime';

export interface TestHooks {
  /** How many requests the model was sent since this Worker started. */
  readonly requestCount: () => number;
  /** The tool results the model was shown in its request number `index`, as text, in order. */
  readonly toolResults: (index: number) => string[];
  /** The main agent's event log, each event as the JSON the wire codec gives. Empty until the session is open. */
  readonly events: () => string[];
}

/** Puts the hooks on this Worker's global. Returns what `startAgent` is to be told the session with. */
export function installHooks(requests: readonly ModelRequest[]): (session: Session) => void {
  let session: Session | undefined;
  const hooks: TestHooks = {
    requestCount: () => requests.length,
    toolResults: (index) => {
      const out: string[] = [];
      for (const item of requests[index]?.items ?? []) {
        if (item.kind !== 'ToolResults') continue;
        for (const result of item.results) out.push(`${result.status}: ${new TextDecoder().decode(result.content.bytes)}`);
      }
      return out;
    },
    events: () => (session === undefined ? [] : session.read(MAIN_AGENT, 0, Number.MAX_SAFE_INTEGER).map((event) => wire.agentEvent.encode(event))),
  };
  Object.defineProperty(globalThis, 'fwaTest', { value: hooks });
  return (opened) => {
    session = opened;
  };
}
