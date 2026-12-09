// The agent's Worker as the Cloudflare tests run it: the same agent object as
// the shipped entry, with a scripted model in place of the vendors' SDKs (O6).
//
// A script is the text of a user message, as JSON, and it is followed until
// the next user message that is one, as in the browser tests. The script is
// in the event log, so a session that comes back after a kill continues it.
// Before it answers, the model reads the bytes of each image the request names
// from the store, and fails the call if they are not the bytes the log names.

import { scriptedProvider } from '@fwa/evals';
import type { ScriptedReply } from '@fwa/evals';
import { err, hashBytes } from '@fwa/core';
import type { ModelRequest } from '@fwa/core';
import type { ModelCallContext, ModelProvider } from '@fwa/ports';
import { agentObject, routeRequest } from '../../src/agent/agent-object.ts';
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

/**
 * Reads the bytes of every image the request names, as a vendor's adapter
 * does to put them in its request (PJ3), and says why when a stored image is
 * not the one the log names: the call then fails, and the test sees it.
 */
function imagesNotIntact(request: ModelRequest, context: ModelCallContext): string | undefined {
  for (const item of request.items) {
    if (item.kind !== 'User') continue;
    for (const image of item.images) {
      const bytes = context.image(image);
      if (bytes.length !== image.size || hashBytes(bytes) !== image.hash) return `the image ${image.hash} came back as ${bytes.length} bytes hashing to ${hashBytes(bytes)}, not ${image.size}`;
    }
  }
  return undefined;
}

const provider: ModelProvider = {
  name: 'anthropic',
  call: async (request, context) => {
    const scripted = sinceScript(request);
    const broken = imagesNotIntact(scripted.request, context);
    if (broken !== undefined) return err({ kind: 'ProviderError', status: 500, detail: broken, retried: 0 });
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
    // A test stands in for a deployment given another client token by naming it in this header.
    const token = request.headers.get('fwa-test-client-token') ?? env.CLIENT_TOKEN;
    return routeRequest(request, { ...env, AGENT: counted(env.AGENT), CLIENT_TOKEN: token });
  },
};
