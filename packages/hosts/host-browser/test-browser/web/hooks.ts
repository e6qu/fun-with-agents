// What the browser tests read from the agent's Worker. The test entries put it
// on the Worker's global, where Playwright can call it; the shipped entry puts
// nothing there.

import { wire } from '@fwa/codec';
import type { ModelRequest } from '@fwa/core';
import { MAIN_AGENT } from '@fwa/runtime';
import type { Session } from '@fwa/runtime';

/** One answer this Worker was given by `fetch`, as the Worker received it. */
export interface ReceivedAnswer {
  readonly url: string;
  readonly status: number;
  /** The body, each byte as one character. Empty until the whole body has arrived. */
  body: string;
  complete: boolean;
}

export interface TestHooks {
  /** Every answer `fetch` gave this Worker since `noteAnswers` was called, in order. */
  readonly received: () => ReceivedAnswer[];
  /** How many requests the model was sent since this Worker started. */
  readonly requestCount: () => number;
  /** The tool results the model was shown in its request number `index`, as text, in order. */
  readonly toolResults: (index: number) => string[];
  /**
   * The main agent's event log, each event as the JSON the wire codec gives. Empty until the session is open.
   * Read in a task of its own: Firefox can run a debugger's evaluation in the middle of a synchronous call,
   * and a read there would meet the database half written.
   */
  readonly events: () => Promise<string[]>;
}

const received: ReceivedAnswer[] = [];

/**
 * Notes every answer `fetch` gives this Worker from now on, without changing
 * what the caller is given. A test reads here what the Worker was sent: on some
 * builds of the browser the body of a Worker's request cannot be asked for from
 * outside once it has been read.
 */
export function noteAnswers(): void {
  const inner = globalThis.fetch.bind(globalThis);
  globalThis.fetch = async (input, init) => {
    const response = await inner(input, init);
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const answer: ReceivedAnswer = { url, status: response.status, body: '', complete: false };
    received.push(answer);
    void response
      .clone()
      .arrayBuffer()
      .then(
        (buffer) => {
          let text = '';
          const bytes = new Uint8Array(buffer);
          for (let at = 0; at < bytes.length; at += 8192) text += String.fromCharCode(...bytes.subarray(at, at + 8192));
          answer.body = text;
          answer.complete = true;
        },
        // Left incomplete: the test that reads it says so.
        () => undefined,
      );
    return response;
  };
}

/** Puts the hooks on this Worker's global. Returns what `startAgent` is to be told the session with. */
export function installHooks(requests: readonly ModelRequest[]): (session: Session) => void {
  let session: Session | undefined;
  const hooks: TestHooks = {
    received: () => received.map((answer) => ({ ...answer })),
    requestCount: () => requests.length,
    toolResults: (index) => {
      const out: string[] = [];
      for (const item of requests[index]?.items ?? []) {
        if (item.kind !== 'ToolResults') continue;
        for (const result of item.results) out.push(`${result.status}: ${new TextDecoder().decode(result.content.bytes)}`);
      }
      return out;
    },
    events: () =>
      new Promise((resolve, reject) => {
        setTimeout(() => {
          try {
            resolve(session === undefined ? [] : session.read(MAIN_AGENT, 0, Number.MAX_SAFE_INTEGER).map((event) => wire.agentEvent.encode(event)));
          } catch (cause) {
            reject(cause instanceof Error ? cause : new Error(String(cause)));
          }
        }, 0);
      }),
  };
  Object.defineProperty(globalThis, 'fwaTest', { value: hooks });
  return (opened) => {
    session = opened;
  };
}
