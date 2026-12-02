// The agent's Worker as the Cloudflare tests run it: the same agent object as
// the shipped entry, with a scripted model in place of the vendors' SDKs (O6).
//
// A script is the text of a user message, as JSON, and it is followed until
// the next user message that is one, as in the browser tests. The script is
// in the event log, so a session that comes back after a kill continues it.

import { scriptedProvider } from '@fwa/evals';
import type { ScriptedReply } from '@fwa/evals';
import type { ModelRequest } from '@fwa/core';
import type { ModelProvider } from '@fwa/ports';
import { agentObject, routeToSession } from '../../src/agent/agent-object.ts';
import type { AgentEnv } from '../../src/agent/agent-object.ts';
import type { ObjectNamespace } from '../../src/platform/platform.ts';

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

export const Agent = agentObject(() => [provider]);

// What the router has asked of the namespace, counted for the test that a request without a ticket creates no
// object: a name made into an id, and a request sent to an object, which is what creates it on the platform.
const named = new Set<string>();
let reached = 0;

function counted(namespace: ObjectNamespace): ObjectNamespace {
  return {
    idFromName: (name) => {
      named.add(name);
      return namespace.idFromName(name);
    },
    get: (id) => {
      const stub = namespace.get(id);
      return {
        fetch: (request) => {
          reached += 1;
          return stub.fetch(request);
        },
      };
    },
  };
}

export default {
  fetch: (request: Request, env: AgentEnv): Promise<Response> => {
    if (new URL(request.url).pathname === '/test/objects') return Promise.resolve(Response.json({ named: [...named].sort(), reached }));
    return routeToSession(request, { ...env, AGENT: counted(env.AGENT) });
  },
};
