// The agent component as the tests build it: the same `sessionExport` as the
// shipped entry, with a scripted model in place of the vendors' SDKs (O6).
//
// A script is the text of a user message, as JSON, and it is followed until
// the next user message that is one (as in the browser host's tests). A test
// so keeps its script beside its assertions, and a session that is opened
// again continues from its event log.

import { scriptedProvider } from '@fwa/evals';
import type { ScriptedReply } from '@fwa/evals';
import type { ModelRequest } from '@fwa/core';
import type { ModelProvider } from '@fwa/runtime';
import { sessionExport } from '../../src/guest/agent.ts';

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
    return scriptedProvider('anthropic', scripted.script).provider.call(scripted.request, context);
  },
};

export const session = sessionExport([provider]);
