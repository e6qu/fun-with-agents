// The server of the browser host (7.3): two HTTP servers, one for each origin.
//
//   the app origin      the page, the agent's Worker, and the files the Worker
//                       reads when it starts: its configuration, what the build
//                       is made of, and the binaries of the tools;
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

import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { Option } from '@fwa/core';
import { parseSessionConfig } from '@fwa/host-node/assemble';
import { inlineScriptHashes, readSelfSources, repoRoot, startHttpServer } from '@fwa/host-node';
import type { RunningServer } from '@fwa/host-node';
import type { Config, Observer } from '@fwa/runtime';
import { wasiToolPins } from '@fwa/wasm-tools';
import { TYPESCRIPT_LIBRARY_FILE } from '@fwa/workspace-host/typecheck';
import { PATHS, SQLITE_WASM, bootInfo, selfBundle, typescriptLibrary, wasiToolPath } from '../messages/messages.ts';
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

function served(contentType: string, body: Uint8Array): Served {
  return { contentType, body, etag: `"${createHash('sha256').update(body).digest('hex').slice(0, 32)}"` };
}

const TEXT = new TextEncoder();
const JS = 'text/javascript; charset=utf-8';
const HTML = 'text/html; charset=utf-8';
const JSON_TYPE = 'application/json; charset=utf-8';
const WASM = 'application/wasm';

type BrowserConfig = Extract<Config['browser'], { readonly kind: 'Browser' }>;

function escapeAttribute(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
}

/** The page: the web client's own document (21.4), with this host's script in place of the HTTP client's. */
function pageDocument(): string {
  const template = readFileSync(join(repoRoot, 'packages/ui/ui-web/static/index.html'), 'utf8');
  const importMap = '<!--IMPORT_MAP-->\n';
  const script = '<script type="module" src="/ui/app/dom/main.ts"></script>';
  if (!template.includes(importMap) || !template.includes(script)) throw new Error('packages/ui/ui-web/static/index.html no longer has the two lines the browser host replaces');
  return template.replace(importMap, '').replace(script, `<script type="module" src="${PATHS.page}"></script>`);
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

  const built = await buildBrowserHost(options.entries);

  const pyodide = dirname(createRequire(join(repoRoot, 'packages/sandbox/python/package.json')).resolve('pyodide/package.json'));
  const sqliteWasm = readFileSync(join(dirname(createRequire(join(repoRoot, 'packages/hosts/host-browser/package.json')).resolve('@sqlite.org/sqlite-wasm')), 'sqlite3.wasm'));
  if (createHash('sha256').update(sqliteWasm).digest('hex') !== SQLITE_WASM.sha256) throw new Error(`the installed sqlite3.wasm is not the pinned one (${SQLITE_WASM.version})`);
  const typescript = createRequire(join(repoRoot, 'package.json')).resolve('typescript/lib/typescript.js');
  // The library files beside the compiler, which the type checker reads (30.3): the same ones a realm on Node is given.
  const libraries = readdirSync(dirname(typescript))
    .filter((name) => TYPESCRIPT_LIBRARY_FILE.test(name))
    .sort()
    .map((name) => ({ name, text: readFileSync(join(dirname(typescript), name), 'utf8') }));
  const self = readSelfSources('browser', options.commit);

  const pageHtml = pageDocument();
  const page = served(HTML, TEXT.encode(pageHtml));
  const css = (path: string): Served => served('text/css; charset=utf-8', readFileSync(join(repoRoot, path)));
  const app = new Map<string, Served>([
    ['/', page],
    ['/index.html', page],
    ['/ui/style.css', css('packages/ui/ui-web/static/style.css')],
    ['/ui/design/tokens.css', css('packages/ui/design/styles/tokens.css')],
    ['/ui/design/components.css', css('packages/ui/design/styles/components.css')],
    [PATHS.page, served(JS, built.page)],
    [PATHS.agentWorker, served(JS, built.agent)],
    [PATHS.boot, served(JSON_TYPE, TEXT.encode(bootInfo.encode({ session: options.session, config: options.configText, followQueue: options.followQueue })))],
    [PATHS.self, served(JSON_TYPE, TEXT.encode(selfBundle.encode(self)))],
    [PATHS.sqliteWasm, served(WASM, sqliteWasm)],
    [PATHS.quickjsWasm, served(WASM, readFileSync(join(repoRoot, 'packages/sandbox/wasm-tools/dist/quickjs.wasm')))],
    [PATHS.pyodideWasm, served(WASM, readFileSync(join(pyodide, 'pyodide.asm.wasm')))],
    [PATHS.pyodideStdlib, served('application/zip', readFileSync(join(pyodide, 'python_stdlib.zip')))],
    [PATHS.pyodideLock, served(JSON_TYPE, readFileSync(join(pyodide, 'pyodide-lock.json')))],
    [PATHS.typescript, served(JS, readFileSync(typescript))],
    [PATHS.typescriptLibrary, served(JSON_TYPE, TEXT.encode(typescriptLibrary.encode(libraries)))],
  ]);
  // The WASI tools `run_command` runs (D5), as this build pins them. The realm checks each again when it starts.
  for (const tool of wasiToolPins) {
    const wasm = readFileSync(join(repoRoot, `packages/sandbox/wasm-tools/dist/${tool.name}.wasm`));
    if (createHash('sha256').update(wasm).digest('hex') !== tool.sha256) throw new Error(`packages/sandbox/wasm-tools/dist/${tool.name}.wasm is not the pinned binary (${tool.version})`);
    app.set(wasiToolPath(tool.name), served(WASM, wasm));
  }
  const policies = sandboxPolicies(browser);
  const sandbox = new Map<string, Served>([
    [PATHS.frame, served(HTML, TEXT.encode(frameDocument(browser.appOrigin)))],
    [PATHS.frameScript, served(JS, built.frame)],
    [PATHS.realmWorker, served(JS, built.realm)],
  ]);

  const appHeaders = { 'content-security-policy': appPolicy(config, browser, inlineScriptHashes(pageHtml)) };
  const appServer = await startHttpServer({ host: options.app.host, port: options.app.port, handler: handler(app, () => appHeaders), log: options.log });
  let sandboxServer: RunningServer;
  try {
    sandboxServer = await startHttpServer({
      host: options.sandbox.host,
      port: options.sandbox.port,
      // A Worker is governed by the policy its own script came with, so the realm's script carries the stricter one.
      handler: handler(sandbox, (path) => ({ 'content-security-policy': path === PATHS.realmWorker ? policies.realm : policies.frame })),
      log: options.log,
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
