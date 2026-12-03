// The agent's Worker as most browser tests run it: the same `startAgent` as
// the shipped entry, with a scripted model in place of the vendors' SDKs (O6).
//
// A script is the text of a user message, as JSON, and it is followed until
// the next user message that is one. A test so keeps its script beside its
// assertions, and the script is in the event log, which is what a session that
// comes back after a reload continues from.

import { scriptedProvider } from '@fwa/evals';
import type { ScriptedReply } from '@fwa/evals';
import type { ModelRequest } from '@fwa/core';
import type { ModelProvider } from '@fwa/ports';
import { startAgent } from '../../src/web/agent.ts';
import { PATHS } from '../../src/messages/messages.ts';
import { installHooks } from './hooks.ts';

const requests: ModelRequest[] = [];

/** The request as the script sees it: from the last user message that is a script onwards. */
function sinceScript(request: ModelRequest): { readonly script: readonly ScriptedReply[]; readonly request: ModelRequest } {
  for (let index = request.items.length - 1; index >= 0; index -= 1) {
    const item = request.items[index];
    if (item === undefined || item.kind !== 'User' || !item.text.startsWith('[')) continue;
    return { script: JSON.parse(item.text) as ScriptedReply[], request: { ...request, items: request.items.slice(index) } };
  }
  throw new Error('the request holds no user message that is a script');
}

const provider: ModelProvider = {
  name: 'anthropic',
  call: (request, context) => {
    const scripted = sinceScript(request);
    requests.push(scripted.request);
    return scriptedProvider('anthropic', scripted.script).provider.call(scripted.request, context);
  },
};

startAgent({ providers: [provider], boot: PATHS.boot, configure: (config) => config, opened: installHooks(requests) });
