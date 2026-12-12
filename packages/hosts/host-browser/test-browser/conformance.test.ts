// The conformance suites of the ports (13, 17.1) against the browser host's
// implementations, in the browser engine FWA_BROWSER names: in the agent's Worker on the app origin (the
// Store and the fact store on OPFS, the timers, telemetry, the secrets in the
// app origin's storage, the hook runner in place and on the hook Worker, the decision service's adapter, the
// egress proxy and a relay's client, and the workspace realm as the session reaches it) and in the realm's Worker on
// the sandbox origin (the workspace filesystem over its BlockStore on OPFS).
// The same suites run on Node and Deno in `evals/test/conformance.test.ts` and
// `workspace-host/test/node.test.ts`.

import { after, test } from 'node:test';
import type { Page, Worker } from 'playwright';
import { largeStorageSkip, loopKillSkip } from './engine.ts';
import { agentWorker, offline, realmWorker, startHost } from './support.ts';
import type { ConformanceHooks } from './web/conformance-hooks.ts';

const host = await startHost({ access: 'local-key', decisions: { kind: 'Off' }, agent: 'conformance', provider: 'anthropic', configure: () => undefined, upstream: offline });
after(() => host.close());
const page: Page = await host.open();

/**
 * The cases a Worker carries, asked again when the Worker does not answer in
 * time.
 */
async function names(worker: () => Worker): Promise<string[]> {
  for (let attempt = 1; ; attempt++) {
    const asked = worker().evaluate(() => (globalThis as unknown as { fwaConformance: ConformanceHooks }).fwaConformance.names());
    const timedOut = new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 20_000));
    const answer = await Promise.race([asked.catch(() => undefined), timedOut]);
    if (answer !== undefined && answer.length > 0) return answer;
    if (attempt === 5) throw new Error(`the Worker named no conformance cases in ${attempt} attempts; the consoles said:\n${host.console.slice(-30).join('\n')}`);
  }
}

/** Runs one case in the Worker as it is when the case starts: a hard kill of the realm replaces its Worker. */
function define(where: string, worker: () => Worker, name: string): void {
  test(`${name} [browser, ${where}]`, { timeout: 180_000, skip: (name.startsWith('BlockStore on OPFS') && largeStorageSkip) || (name.includes('ended by the hard kill') && loopKillSkip) }, async () => {
    const failure = await worker().evaluate((one) => (globalThis as unknown as { fwaConformance: ConformanceHooks }).fwaConformance.run(one), name);
    if (failure !== '') {
      // What SQLite's file system said on the page's consoles, which its error code alone does not say.
      const said = host.console.filter((line) => /sqlite|opfs|sahpool|DOMException|NotReadable|Quota/i.test(line)).slice(-20);
      throw new Error(said.length === 0 ? failure : `${failure}\nThe consoles said:\n${said.join('\n')}`);
    }
  });
}

// The realm's cases first: the workspace's own kill case ends the realm's Worker, and the next one starts afresh.
// Both are asked before a case is defined: a test starts once it is defined, and were every one defined so far to end
// (as when WebKit skips the realm's), the file would end, and close the browser, before the agent's were asked for.
const realmCases = await names(() => realmWorker(page));
const agentCases = await names(() => agentWorker(page));
for (const name of realmCases) define('realm Worker, sandbox origin', () => realmWorker(page), name);
for (const name of agentCases) define("agent's Worker, app origin", () => agentWorker(page), name);

// SQLite's own report that the files are still held, while a new realm waits for the killed one's to be let go, is
// logged as an error and is expected (V3); an uncaught error is not.
test('nothing the conformance runs did was left uncaught in the page', () => {
  const errors = host.console.filter((line) => line.startsWith('uncaught:'));
  if (errors.length > 0) throw new Error(errors.join('\n'));
});
