// Starting the workspace realm as a facet of the agent object (7.3): the
// agent's side of the one message channel (section 5). The workspace Worker
// is handed to the Worker loader with outbound network disabled and no
// bindings, and its `Workspace` class runs as a facet, an object inside this
// one with a database of its own. The channel is a WebSocket the facet
// answers; each message is one encoded request or answer of the realm
// protocol, and what arrives is parsed as untrusted input by the realm client.
//
// The hard kill (7.1) is aborting the facet. Its next instance opens the same
// database, and the store undoes what was not committed (S4).

import type { StartRealm } from '@fwa/runtime';
import { responseSocket } from '../platform/platform.ts';
import type { ObjectState, PlatformWebSocket, WorkerLoader } from '../platform/platform.ts';
import { REALM_CHANNEL_URL, WORKSPACE_FACET, realmInit } from '../workspace/realm-init.ts';
import type { RealmInit } from '../workspace/realm-init.ts';
import type { WorkspaceWorker } from './deployment.ts';

export interface FacetRealmOptions {
  readonly ctx: ObjectState;
  readonly loader: WorkerLoader;
  readonly worker: WorkspaceWorker;
  readonly init: RealmInit;
  readonly diagnostics: (text: string) => void;
}

export function facetRealm(options: FacetRealmOptions): StartRealm {
  const { ctx, loader, worker } = options;
  return (events) => {
    let over = false;
    let killed = false;
    let socket: PlatformWebSocket | undefined;
    const queued: string[] = [];
    const end = (detail: string): void => {
      if (over) return;
      over = true;
      events.ended(detail);
    };
    const loaded = loader.get(worker.id, () => ({
      compatibilityDate: worker.compatibilityDate,
      compatibilityFlags: worker.compatibilityFlags,
      mainModule: worker.mainModule,
      modules: worker.modules,
      // Section 11 on this host: no network and no bindings. The realm checks both before it opens anything (S6).
      globalOutbound: null,
      env: {},
    }));
    const facet = ctx.facets.get(WORKSPACE_FACET, () => ({ class: loaded.getDurableObjectClass('Workspace') }));
    facet.fetch(new Request(REALM_CHANNEL_URL, { headers: { upgrade: 'websocket' } })).then(
      (response) => {
        const channel = responseSocket(response);
        if (channel === undefined) return end(`the workspace facet answered ${response.status} and opened no channel`);
        if (killed) return;
        channel.accept();
        channel.addEventListener('message', (event) => {
          if (typeof event.data === 'string') events.line(event.data);
          else options.diagnostics('the workspace sent a message that is not text');
        });
        channel.addEventListener('close', (event) => end(`the channel to the workspace closed (${event.code ?? 'no code'} ${event.reason ?? ''})`));
        channel.addEventListener('error', () => end('the channel to the workspace failed'));
        channel.send(realmInit.encode(options.init));
        for (const line of queued.splice(0)) channel.send(line);
        socket = channel;
      },
      (cause: unknown) => end(`the workspace facet could not be reached: ${cause instanceof Error ? cause.message : String(cause)}`),
    );
    const kill = (): void => {
      killed = true;
      try {
        ctx.facets.abort(WORKSPACE_FACET, new Error('the hard time limit of a program passed'));
      } catch (cause) {
        options.diagnostics(`aborting the workspace facet: ${cause instanceof Error ? cause.message : String(cause)}`);
      }
      end('killed');
    };
    return {
      send: (line) => {
        if (socket === undefined) queued.push(line);
        else socket.send(line);
      },
      kill,
      // The facet is this session's own sandbox: leaving it is ending it.
      leave: kill,
    };
  };
}
