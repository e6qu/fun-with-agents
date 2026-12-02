// The outer Worker of the facet form (section 7.3: "Durable Object facet
// loaded with outbound network disabled"). Shared by the V2 and V10 spikes.
//
// A Durable Object here loads the workspace Worker from code handed to the
// Worker loader, with `globalOutbound: null`, and runs that Worker's
// `Workspace` class as a facet of itself: an object inside this one, with a
// SQLite database of its own. Requests are passed straight to the facet.
//
// The outer Worker's entry module is written by the driver (`facetEntry` in
// `workerd.ts`): it imports the workspace's modules, which the platform has
// compiled by then, and passes them here.

import { DurableObject } from 'cloudflare:workers';
import type { ObjectNamespace, WorkerLoader } from './platform-types.ts';

interface Environment {
  readonly HOST: ObjectNamespace;
  readonly LOADER: WorkerLoader;
}

export interface FacetHost {
  readonly Host: unknown;
  readonly handler: { readonly fetch: (request: Request, env: Environment) => Promise<Response> };
}

/** `modules` is the whole workspace Worker; its entry is `worker.js`. */
export function facetHost(compatibilityDate: string, compatibilityFlags: readonly string[], modules: { readonly [name: string]: unknown }): FacetHost {
  class Host extends DurableObject<Environment> {
    async fetch(request: Request): Promise<Response> {
      // A request may ask for the workspace to be loaded under a processor-time limit, to see what the loader does with one.
      const cpuMs = new URL(request.url).searchParams.get('cpuMs');
      const name = cpuMs === null ? 'workspace' : `workspace-limited-${cpuMs}`;
      const worker = this.env.LOADER.get(name, () => {
        const code = { compatibilityDate, compatibilityFlags, mainModule: 'worker.js', modules, globalOutbound: null, env: {} };
        return cpuMs === null ? code : { ...code, limits: { cpuMs: Number(cpuMs) } };
      });
      const facet = this.ctx.facets.get(name, () => ({ class: worker.getDurableObjectClass('Workspace') }));
      return facet.fetch(request);
    }
  }
  return {
    Host,
    handler: {
      fetch: (request, env) => {
        const object = new URL(request.url).searchParams.get('object');
        if (object === null) return Promise.resolve(new Response('which object?', { status: 400 }));
        return env.HOST.get(env.HOST.idFromName(object)).fetch(request);
      },
    },
  };
}
