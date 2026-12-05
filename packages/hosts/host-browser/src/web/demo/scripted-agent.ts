// The agent's Worker of the demo with no key: the shipped `startAgent`, with
// the demo's script in place of the vendors' SDKs (O6). It has no key and
// its configuration allows no request to a model's host. Each message the
// visitor sends plays the script from its start: the script sees the request
// from the last user message on.

import { scriptedProvider } from '@fwa/evals';
import type { ModelRequest } from '@fwa/core';
import type { ModelProvider } from '@fwa/ports';
import { startAgent } from '../agent.ts';
import { DEMO_BOOT, logDirectoryIn } from './boot.ts';
import { workerScope } from '../worker-api.ts';
import { demoScript } from './script.ts';

/** The request from the visitor's last message on, and which of their messages that is. */
function sinceLastMessage(request: ModelRequest): { readonly round: number; readonly request: ModelRequest } {
  let round = 0;
  let last = -1;
  request.items.forEach((item, index) => {
    if (item.kind !== 'User') return;
    round += 1;
    last = index;
  });
  if (last < 0) throw new Error('the request holds no message of the visitor');
  return { round, request: { ...request, items: request.items.slice(last) } };
}

const provider: ModelProvider = {
  name: 'anthropic',
  call: (request, context) => {
    const since = sinceLastMessage(request);
    return scriptedProvider('anthropic', demoScript(since.round)).provider.call(since.request, context);
  },
};

startAgent({ providers: [provider], boot: DEMO_BOOT.scripted, logDirectory: logDirectoryIn(new URL(workerScope().location.href).search), configure: (config) => config, opened: () => undefined });
