// The browser host as static files: the demo the project's site serves at
// `/demo/` (DESIGN 32.4). There is no server: GitHub Pages serves files, sends
// no headers of the host's choosing, and has one origin. What `fwa-browser
// serve` says in headers is said here in the documents themselves:
//
//   index.html    the page, with its policy in a `<meta>` element. A policy
//                 so given cannot say `frame-ancestors`, so the page can be
//                 framed by another site.
//   frame.html    the sandbox frame, with its one script inline and named by
//                 its hash in its policy, which forbids every connection. The
//                 page makes it with `sandbox="allow-scripts"`, so it runs in
//                 an opaque origin (`browser.sandboxOrigin` "null"), and the
//                 realm it starts from a blob inherits its policy.
//   realm.js      the realm, as a classic script: an opaque origin can start
//                 a Worker from a blob only as one.
//   hooks.js      the hook Worker the agent's Worker starts (H3), with no
//                 policy of its own, as the agent's Worker has none.
//   host/demo.json  the demo's own settings (`DemoSettings`), which the page
//                 reads: how large a workspace it keeps in this browser.
//
// Nothing here needs cross-origin isolation, so neither COOP nor COEP is
// sent, and there is no service worker to send them. The agent's Worker, a
// file of the site, runs with no policy of its own: a static host cannot give
// a Worker one. Its requests still leave only through its egress proxy.
//
// Every path is relative, so the demo works under any base path. The app
// origin is written into each boot file, because the agent checks that it
// runs where its configuration says.

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Option } from '@fwa/core';
import { inlineScriptHashes } from '@fwa/host-node';
import { parseSessionConfig } from '@fwa/host-node/assemble';
import { DEFAULT_EXAMPLE, exampleConfig } from '@fwa/evals';
import { PATHS, bootInfo } from '../messages/messages.ts';
import { DEMO_BOOT, DEMO_SCRIPTS, demoSettings } from '../web/demo/boot.ts';
import { HTML, JS, JSON_TYPE, CSS, clientDocument, sharedAppFiles, textFile } from './assets.ts';
import type { HostFile } from './assets.ts';
import { bundle, bundleInstallers } from './build.ts';

const here = dirname(fileURLToPath(import.meta.url));
const web = (file: string): string => resolve(here, '../web', file);

/** A file in the output that says the directory is the demo's, so a rebuild may replace it and nothing else. */
const MARKER = '.fwa-demo';

/** How many frames may wait for the page before it is made to reattach (A4). */
const FOLLOW_QUEUE = 1000;

/** The session every visit opens: the one stored in the browser, or a new one in its place (`demo-page.ts`). */
const SESSION = 'demo';

export interface StaticBuildOptions {
  /** The directory to write. It must not exist, or be a demo this function wrote before. */
  readonly out: string;
  /** The origin the site is served from, such as `https://e6qu.github.io`, with no path. */
  readonly appOrigin: string;
  /** Reads the commit checked out at a directory, for the agent's identity (section 16). */
  readonly commit: (repository: string) => Option<string>;
  /** The largest workspace the page keeps in the visitor's browser, in bytes (`DemoSettings`). */
  readonly storedWorkspaceBytes: number;
}

function escapeAttribute(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
}

type Model = { readonly kind: 'Vendor'; readonly provider: 'anthropic' | 'openai'; readonly model: string } | { readonly kind: 'Scripted' };

/** A role's model block, made to say it is a script, at no price. */
function scriptedModel(block: unknown): unknown {
  if (typeof block !== 'object' || block === null) throw new Error('the example configuration has a role with no model');
  return { ...block, model: 'scripted-demo', pricing: { inputPerMillion: 0, outputPerMillion: 0, cacheReadPerMillion: 0, cacheWritePerMillion: 0 } };
}

/**
 * The demo's configuration: the browser example, on one origin with an opaque
 * sandbox. The scripted one names no model host and holds no key. In both the
 * sandbox is never stopped for being idle, because a realm that stops takes
 * the workspace with it.
 */
export function demoConfig(appOrigin: string, model: Model): { readonly text: string; readonly reach: readonly string[] } {
  const config = JSON.parse(
    exampleConfig({
      ...DEFAULT_EXAMPLE,
      provider: model.kind === 'Vendor' ? model.provider : 'anthropic',
      model: model.kind === 'Vendor' ? model.model : 'claude-haiku-5-5',
      browser: { kind: 'Browser', appOrigin, sandboxOrigin: 'null', modelAccess: { kind: 'local-key' } },
    }),
  ) as { [setting: string]: unknown };
  // A day: longer than a visit. The realm holds the workspace in its memory (S3 departure), so it is not stopped while the page is open.
  config['sandboxIdleStopMs'] = 86_400_000;
  if (model.kind === 'Scripted') {
    const roles = config['roles'];
    const egress = config['egress'];
    const secrets = config['secrets'];
    if (!Array.isArray(roles) || typeof egress !== 'object' || egress === null || typeof secrets !== 'object' || secrets === null) throw new Error('the example configuration has changed shape');
    config['roles'] = roles.map((role: unknown) => (typeof role === 'object' && role !== null ? { ...role, model: scriptedModel(Reflect.get(role, 'model')) } : role));
    config['reviewer'] = scriptedModel(config['reviewer']);
    const rules: unknown = Reflect.get(egress, 'rules');
    if (!Array.isArray(rules)) throw new Error('the example configuration has no egress rules');
    config['egress'] = { ...egress, rules: rules.filter((rule: unknown) => typeof rule === 'object' && rule !== null && Reflect.get(rule, 'id') !== 'model'), bindings: [] };
    config['secrets'] = { ...secrets, names: [] };
    // No model route is open, so no role's call is served on one: every route refuses a call with no output limit.
    config['egressServe'] = {
      missingOutputLimit: roles.map((role: unknown) => {
        const name: unknown = typeof role === 'object' && role !== null ? Reflect.get(role, 'name') : undefined;
        if (typeof name !== 'string') throw new Error('the example configuration has a role with no name');
        return { role: name, anthropic: { kind: 'Refuse' }, openai: { kind: 'Refuse' } };
      }),
    };
  }
  const text = JSON.stringify(config, null, 2);
  // Checked as the agent will check it, so a configuration that does not open is never published.
  const parsed = parseSessionConfig(text);
  return { text, reach: parsed.egress.rules.map((rule) => `https://${rule.host}`) };
}

/** The sandbox frame, with its script inline and its policy in the document. */
function frameDocument(appOrigin: string, script: string): string {
  if (script.includes('</script')) throw new Error('the frame script holds "</script" and cannot be put inline');
  const body = `<script>${script}</script>`;
  const [hash] = inlineScriptHashes(body);
  if (hash === undefined) throw new Error('the frame script has no hash');
  // As the sandbox origin's policies of `fwa-browser serve`, without the headers' `frame-ancestors`. The realm,
  // started from a blob, has this policy too: it may compile WebAssembly and load nothing, and it can start no
  // Worker but one from a blob, as the frame does (a departure from `worker-src 'none'` there).
  const policy = ["default-src 'none'", `script-src ${hash} 'wasm-unsafe-eval'`, 'worker-src blob:', "connect-src 'none'", "base-uri 'none'", "form-action 'none'"].join('; ');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<meta name="fwa-app-origin" content="${escapeAttribute(appOrigin)}">
<title>workspace sandbox</title>
${body}
</head>
<body></body>
</html>
`;
}

/**
 * The page: the web client's document, with the demo's script and styles and
 * its policy in the document. `reach` is every host the configurations' egress
 * rules name, as `fwa-browser serve` allows them.
 */
function pageDocument(reach: readonly string[]): string {
  const page = clientDocument(PATHS.page, `<link rel="stylesheet" href="${DEMO_SCRIPTS.style}">`);
  const charset = '<meta charset="utf-8">';
  if (!page.includes(charset)) throw new Error('the web client document has no charset declaration');
  const policy = [
    "default-src 'none'",
    ["script-src 'self' 'wasm-unsafe-eval'", ...inlineScriptHashes(page)].join(' '),
    "style-src 'self'",
    // `blob:`: the thumbnails of images attached in the composer, made from their bytes in the page.
    "img-src 'self' blob:",
    // The page reads its own files. A static host gives the agent's Worker no policy of its own; this is what it would have.
    `connect-src ${["'self'", ...new Set(reach)].join(' ')}`,
    "frame-src 'self'",
    "worker-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');
  return page.replace(charset, `${charset}\n<meta http-equiv="Content-Security-Policy" content="${policy}">`);
}

function prepare(out: string): void {
  if (existsSync(out)) {
    if (!existsSync(join(out, MARKER))) throw new Error(`${out} exists and is not a demo this build wrote; remove it or choose another directory`);
    rmSync(out, { recursive: true });
  }
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, MARKER), 'Written by packages/hosts/host-browser (static-build.ts). A rebuild replaces this directory.\n');
}

/** Builds the demo into `out`. Returns how many files were written. */
export async function buildStaticDemo(options: StaticBuildOptions): Promise<number> {
  const parsed = new URL(options.appOrigin);
  if (parsed.origin !== options.appOrigin) throw new Error(`the app origin is an origin, with no path: ${options.appOrigin}`);
  if (!Number.isSafeInteger(options.storedWorkspaceBytes) || options.storedWorkspaceBytes <= 0) throw new Error(`the stored workspace's limit is a whole number of bytes above 0, not ${options.storedWorkspaceBytes}`);
  const [page, keyAgent, scriptedAgent, installers, hooks, frame, realm] = await Promise.all([
    bundle(web('demo/demo-page.ts'), 'Module'),
    bundle(web('demo/key-agent.ts'), 'Classic'),
    bundle(web('demo/scripted-agent.ts'), 'Classic'),
    bundleInstallers(),
    bundle(web('hook-worker-main.ts'), 'Classic'),
    bundle(web('page/frame.ts'), 'Classic'),
    bundle(web('realm-worker.ts'), 'Classic'),
  ]);
  const configs = {
    scripted: demoConfig(options.appOrigin, { kind: 'Scripted' }),
    claude: demoConfig(options.appOrigin, { kind: 'Vendor', provider: 'anthropic', model: 'claude-haiku-5-5' }),
    openai: demoConfig(options.appOrigin, { kind: 'Vendor', provider: 'openai', model: 'gpt-5.2' }),
  };
  const reach = [configs.scripted, configs.claude, configs.openai].flatMap((config) => config.reach);
  const boot = (config: { readonly text: string }): HostFile => textFile(JSON_TYPE, bootInfo.encode({ session: SESSION, config: config.text, followQueue: FOLLOW_QUEUE }));
  const files = new Map<string, HostFile>([
    ...sharedAppFiles(options.commit),
    ['index.html', textFile(HTML, pageDocument(reach))],
    [DEMO_SCRIPTS.style, textFile(CSS, readFileSync(web('demo/demo.css'), 'utf8'))],
    [PATHS.page, { contentType: JS, body: page }],
    [DEMO_SCRIPTS.keyAgent, { contentType: JS, body: keyAgent }],
    [DEMO_SCRIPTS.scriptedAgent, { contentType: JS, body: scriptedAgent }],
    [PATHS.installers, { contentType: JS, body: installers }],
    [PATHS.hookWorker, { contentType: JS, body: hooks }],
    [PATHS.frame, textFile(HTML, frameDocument(options.appOrigin, new TextDecoder().decode(frame)))],
    [PATHS.realmWorker, { contentType: JS, body: realm }],
    [DEMO_BOOT.settings, textFile(JSON_TYPE, demoSettings.encode({ storedWorkspaceBytes: options.storedWorkspaceBytes }))],
    [DEMO_BOOT.scripted, boot(configs.scripted)],
    [DEMO_BOOT.claude, boot(configs.claude)],
    [DEMO_BOOT.openai, boot(configs.openai)],
  ]);
  prepare(options.out);
  for (const [path, file] of files) {
    const target = join(options.out, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, file.body);
  }
  return files.size;
}
