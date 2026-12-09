// A local `workerd` configuration for a built host (Node-side): the agent's
// Worker with its Durable Object namespace, the Worker loader, the service
// binding to the egress Worker and its static assets; the egress Worker with
// the configuration and the secrets as its bindings. The platform serves a
// deployment's static assets itself; here a Worker stands in for it, over
// the directory the build wrote. This is how the host runs on this machine for
// its tests. It is not a deployment, and it contacts no Cloudflare service.

import { EGRESS_FLAGS } from './build.ts';
import type { BuiltHost, WorkerModule } from './build.ts';
import { capnpText, compatibilityDate } from './workerd.ts';

export interface LocalRun {
  readonly built: BuiltHost;
  readonly agentFlags: readonly string[];
  /** The configuration, as JSON text. Both Workers are given it. */
  readonly configText: string;
  /** The token the egress Worker asks of the agent object. */
  readonly egressToken: string;
  /** The token every client presents to the agent's Worker (21.4). */
  readonly clientToken: string;
  /** Secret values for the egress Worker, by the variable names the configuration binds. */
  readonly secrets: { readonly [variable: string]: string };
  readonly maxRequestBytes: number;
  readonly maxConcurrent: number;
  /**
   * Where the egress Worker's requests go: the internet, or a server on this
   * machine that stands in for it (`host:port`, spoken to in plain HTTP
   * whatever the request's scheme).
   */
  readonly upstream: { readonly kind: 'Internet' } | { readonly kind: 'Local'; readonly address: string };
  /** The directory, relative to the configuration, that holds the objects' databases. */
  readonly objects: string;
}

function modules(list: readonly WorkerModule[]): string {
  return list.map((module) => `(name = ${capnpText(module.name)}, ${module.kind} = embed ${capnpText(module.file)})`).join(',\n    ');
}

export function workerdConfig(run: LocalRun): string {
  const secrets = Object.entries(run.secrets).map(([name, value]) => `(name = ${capnpText(name)}, text = ${capnpText(value)})`);
  const upstream =
    run.upstream.kind === 'Internet' ? '(name = "upstream", network = (allow = ["public"], tlsOptions = (trustBrowserCas = true)))' : `(name = "upstream", external = (address = ${capnpText(run.upstream.address)}, http = ()))`;
  return `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [
    (name = "agent", worker = .agent),
    (name = "egress", worker = .egress),
    (name = "objects", disk = (path = ${capnpText(run.objects)}, writable = true)),
    (name = "assets", worker = .assets),
    (name = "assets-files", disk = (path = ${capnpText(run.built.assets)})),
    ${upstream},
    # The agent's Worker reaches nothing by itself: its only way out is the egress Worker (O3, 24.4).
    (name = "nowhere", network = (allow = [])),
  ],
  sockets = [ (name = "http", address = "127.0.0.1:0", http = (), service = "agent") ],
);
const agent :Workerd.Worker = (
  modules = [
    ${modules(run.built.agent)},
  ],
  compatibilityDate = ${capnpText(compatibilityDate())},
  # The flags it is deployed with, and no other (deploy.ts).
  compatibilityFlags = ${JSON.stringify(run.agentFlags)},
  durableObjectNamespaces = [ (className = "Agent", uniqueKey = "fwa-agent", enableSql = true) ],
  durableObjectStorage = (localDisk = "objects"),
  globalOutbound = "nowhere",
  bindings = [
    (name = "AGENT", durableObjectNamespace = "Agent"),
    (name = "LOADER", workerLoader = ()),
    (name = "EGRESS", service = "egress"),
    (name = "EGRESS_TOKEN", text = ${capnpText(run.egressToken)}),
    (name = "CLIENT_TOKEN", text = ${capnpText(run.clientToken)}),
    (name = "CONFIG", text = ${capnpText(run.configText)}),
    (name = "ASSETS", service = "assets"),
  ],
);
const assets :Workerd.Worker = (
  modules = [
    ${modules(run.built.localAssets)},
  ],
  compatibilityDate = ${capnpText(compatibilityDate())},
  compatibilityFlags = ["no_nodejs_compat"],
  globalOutbound = "nowhere",
  bindings = [ (name = "FILES", service = "assets-files") ],
);
const egress :Workerd.Worker = (
  modules = [
    ${modules(run.built.egress)},
  ],
  compatibilityDate = ${capnpText(compatibilityDate())},
  compatibilityFlags = ${JSON.stringify(EGRESS_FLAGS)},
  globalOutbound = "upstream",
  bindings = [
    (name = "CONFIG", text = ${capnpText(run.configText)}),
    (name = "EGRESS_TOKEN", text = ${capnpText(run.egressToken)}),
    (name = "MAX_REQUEST_BYTES", text = ${capnpText(String(run.maxRequestBytes))}),
    (name = "MAX_CONCURRENT", text = ${capnpText(String(run.maxConcurrent))}),
    ${secrets.join(',\n    ')}
  ],
);
`;
}
