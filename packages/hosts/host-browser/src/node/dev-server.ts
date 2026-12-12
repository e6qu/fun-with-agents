// The server of the browser host (7.3): two HTTP servers, one for each origin.
//
//   the app origin      the page, the agent's Worker and its hook Worker, and
//                       the files the agent reads when it starts: its
//                       configuration, what the build is made of, and the
//                       binaries of the tools. The hook Worker's script carries
//                       a policy that forbids every connection;
//   the sandbox origin  the frame and the realm's Worker, and nothing else.
//                       Every response carries a policy that forbids every
//                       connection (section 11).
//
// There are always two. A realm on the app's origin could open the agent's
// storage, so one origin is refused here, in the configuration's own checks
// and again by the code that runs on each origin.
//
// The server runs no session and holds no secret: the session is in the
// browser, and its keys are with the relay or in the app origin's storage.
//
// A static host, which has one origin, is the static build's (`static-build.ts`).

import { createHash } from 'node:crypto';
import type { Option } from '@fwa/core';
import { parseSessionConfig } from '@fwa/host-node/assemble';
import { inlineScriptHashes, startHttpServer } from '@fwa/host-node';
import type { RunningServer } from '@fwa/host-node';
import type { Config, Observer } from '@fwa/runtime';
import { PATHS, bootInfo } from '../messages/messages.ts';
import { HTML, JS, JSON_TYPE, clientDocument, sharedAppFiles, textFile } from './assets.ts';
import type { HostFile } from './assets.ts';
import { buildBrowserHost } from './build.ts';
import type { BuildEntries } from './build.ts';

export interface ListenAddress {
  readonly host: string;
  readonly port: number;
}

/** Every option is required; nothing has a default (principle 3). */
export interface BrowserHostOptions {
  /** The configuration, as JSON text. Its `browser` setting names the two origins and where the keys are. */
  readonly configText: string;
  readonly session: string;
  /** How many frames may wait for the page before it is made to reattach (A4). */
  readonly followQueue: number;
  /** Where the app origin is served. */
  readonly app: ListenAddress;
  /** Where the sandbox origin is served. It is never the app's address. */
  readonly sandbox: ListenAddress;
  /** The scripts to build: `ENTRIES`, or a test's own. */
  readonly entries: BuildEntries;
  /** Reads the commit checked out at a directory, for the agent's identity (section 16). */
  readonly commit: (repository: string) => Option<string>;
  /** Where a request that failed is logged. The servers hold no secret, so there is nothing to redact. */
  readonly log: Observer;
}

export interface RunningBrowserHost {
  readonly app: RunningServer;
  readonly sandbox: RunningServer;
  readonly close: () => Promise<void>;
}

interface Served {
  readonly contentType: string;
  readonly body: Uint8Array;
  readonly etag: string;
}

function served(file: HostFile): Served {
  return { ...file, etag: `"${createHash('sha256').update(file.body).digest('hex').slice(0, 32)}"` };
}

/** The files by the path they are served at: each relative path of the host, from the root. */
function servedAt(files: Iterable<readonly [string, HostFile]>): Map<string, Served> {
  return new Map([...files].map(([path, file]) => [`/${path}`, served(file)]));
}

type BrowserConfig = Extract<Config['browser'], { readonly kind: 'Browser' }>;

function escapeAttribute(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
}

function frameDocument(appOrigin: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="fwa-app-origin" content="${escapeAttribute(appOrigin)}">
<title>workspace sandbox</title>
<script type="module" src="${PATHS.frameScript}"></script>
</head>
<body></body>
</html>
`;
}

/**
 * The app origin's policy. Scripts and styles from this origin only; the one
 * frame is the sandbox; connections go to this origin and to where the egress
 * proxy sends: the relay, or with `local-key` the hosts the egress rules name.
 * The page's one inline script, the theme's boot script, is named by its hash.
 */
function appPolicy(config: Config, browser: BrowserConfig, inlineScripts: readonly string[]): string {
  const reach = browser.modelAccess.kind === 'relay' ? [browser.modelAccess.origin] : [...new Set(config.egress.rules.map((rule) => `https://${rule.host}`))];
  return [
    "default-src 'none'",
    ["script-src 'self' 'wasm-unsafe-eval'", ...inlineScripts].join(' '),
    "style-src 'self'",
    // `blob:`: the thumbnails of images attached in the composer, made from their bytes in the page.
    "img-src 'self' blob:",
    `connect-src ${["'self'", ...reach].join(' ')}`,
    `frame-src ${browser.sandboxOrigin}`,
    "worker-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}

/**
 * The sandbox origin's policies (section 11). `connect-src 'none'` is what
 * contains the realm: no fetch, no socket, no event stream. The frame may load
 * its one script and start the realm's Worker. The realm's Worker may load
 * nothing more at all and start no Worker: it is one script, and it compiles
 * WebAssembly from bytes it is handed.
 */
function sandboxPolicies(browser: BrowserConfig): { readonly frame: string; readonly realm: string } {
  const common = ["default-src 'none'", "connect-src 'none'", "base-uri 'none'", "form-action 'none'", `frame-ancestors ${browser.appOrigin}`];
  return {
    frame: [...common, "script-src 'self'", "worker-src 'self'"].join('; '),
    realm: [...common, "script-src 'wasm-unsafe-eval'", "worker-src 'none'"].join('; '),
  };
}

/**
 * The hook Worker's policy (H3): it compiles QuickJS from the bytes the agent
 * hands it, and may load nothing and start no Worker. A hook has no
 * capabilities inside QuickJS; this holds the Worker around it to the same.
 */
const HOOK_WORKER_POLICY = ["default-src 'none'", "script-src 'wasm-unsafe-eval'", "connect-src 'none'", "worker-src 'none'", "base-uri 'none'", "form-action 'none'"].join('; ');

function respond(file: Served, request: Request, headers: { readonly [name: string]: string }): Response {
  const all = {
    'content-type': file.contentType,
    etag: file.etag,
    // Always asked again, and answered from the browser's copy when it is the same: a new build is never mixed with an old one.
    'cache-control': 'no-cache',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    // Neither origin's files can be loaded as a resource by the other.
    'cross-origin-resource-policy': 'same-origin',
    ...headers,
  };
  if (request.headers.get('if-none-match') === file.etag) return new Response(null, { status: 304, headers: all });
  return new Response(request.method === 'HEAD' ? null : new Uint8Array(file.body), { status: 200, headers: { ...all, 'content-length': String(file.body.length) } });
}

function handler(files: ReadonlyMap<string, Served>, headersFor: (path: string) => { readonly [name: string]: string }): (request: Request) => Promise<Response> {
  const plain = { 'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' };
  return (request) => {
    const path = new URL(request.url).pathname;
    const file = files.get(path);
    if (file === undefined) return Promise.resolve(new Response(`there is nothing at ${path}\n`, { status: 404, headers: { ...plain, ...headersFor(path) } }));
    if (request.method !== 'GET' && request.method !== 'HEAD') return Promise.resolve(new Response(`${path} is read with GET\n`, { status: 405, headers: { ...plain, ...headersFor(path) } }));
    return Promise.resolve(respond(file, request, headersFor(path)));
  };
}

function sameAddress(a: ListenAddress, b: ListenAddress): boolean {
  return a.port === b.port && a.port !== 0 && a.host === b.host;
}

/** Builds the host and serves its two origins. One origin is refused. */
export async function startBrowserHost(options: BrowserHostOptions): Promise<RunningBrowserHost> {
  const config = parseSessionConfig(options.configText);
  const browser = config.browser;
  if (browser.kind !== 'Browser') throw new Error('this configuration is not for the browser host: browser.kind must be "Browser"');
  if (sameAddress(options.app, options.sandbox)) {
    throw new Error('the app origin and the sandbox origin must be two origins, in development too (section 11): they were given one address to be served at');
  }
  if (!Number.isInteger(options.followQueue) || options.followQueue < 1) throw new Error('the follow queue holds at least one frame');
  if (browser.sandboxOrigin === 'null') throw new Error('browser.sandboxOrigin "null" is for a static host, which the static build makes: this server serves the sandbox origin itself');

  const built = await buildBrowserHost(options.entries);

  const pageHtml = clientDocument(PATHS.page, '');
  const page = served(textFile(HTML, pageHtml));
  const app = servedAt([
    ...sharedAppFiles(options.commit),
    [PATHS.page, { contentType: JS, body: built.page }],
    [PATHS.agentWorker, { contentType: JS, body: built.agent }],
    [PATHS.installers, { contentType: JS, body: built.installers }],
    [PATHS.hookWorker, { contentType: JS, body: built.hooks }],
    [PATHS.boot, textFile(JSON_TYPE, bootInfo.encode({ session: options.session, config: options.configText, followQueue: options.followQueue }))],
  ]);
  app.set('/', page);
  app.set('/index.html', page);
  const policies = sandboxPolicies(browser);
  const sandbox = servedAt([
    [PATHS.frame, textFile(HTML, frameDocument(browser.appOrigin))],
    [PATHS.frameScript, { contentType: JS, body: built.frame }],
    [PATHS.realmWorker, { contentType: JS, body: built.realm }],
  ]);

  const appHeaders = { 'content-security-policy': appPolicy(config, browser, inlineScriptHashes(pageHtml)) };
  const hookHeaders = { 'content-security-policy': HOOK_WORKER_POLICY };
  // A Worker is governed by the policy its own script came with, so the hook Worker's carries its own.
  const appServer = await startHttpServer({ host: options.app.host, port: options.app.port, handler: handler(app, (path) => (path === `/${PATHS.hookWorker}` ? hookHeaders : appHeaders)), log: options.log, maxConnections: config.server.maxConnections });
  let sandboxServer: RunningServer;
  try {
    sandboxServer = await startHttpServer({
      host: options.sandbox.host,
      port: options.sandbox.port,
      // A Worker is governed by the policy its own script came with, so the realm's script carries the stricter one.
      handler: handler(sandbox, (path) => ({ 'content-security-policy': path === `/${PATHS.realmWorker}` ? policies.realm : policies.frame })),
      log: options.log,
      maxConnections: config.server.maxConnections,
    });
  } catch (cause) {
    await appServer.close();
    throw cause;
  }
  return {
    app: appServer,
    sandbox: sandboxServer,
    close: async () => {
      await Promise.all([appServer.close(), sandboxServer.close()]);
    },
  };
}
