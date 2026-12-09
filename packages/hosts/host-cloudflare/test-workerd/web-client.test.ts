// The web client on the Cloudflare host (design 21.4), in local workerd with
// the stand-in for the platform's static assets: the Worker sends the page at
// a session's address with its content security policy, the page's files are
// static assets named by their content, and the connect address tells a
// wrong ticket (401) from a right one asked without an upgrade (426), which
// is how the page learns that its token was refused. Then the page itself,
// in Chromium (or the engine FWA_BROWSER names) by Playwright: a wrong token
// is asked for again, and the right one opens the session, where a message
// is answered by the scripted model, and a shell opened with Ctrl+` runs a
// command in the workspace.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { reply, say } from '@fwa/evals';
import { chromium, firefox, webkit } from 'playwright';
import type { Browser, BrowserType } from 'playwright';
import { CLIENT_TOKEN, connectPath, startHost } from './support/host.ts';
import type { Host } from './support/host.ts';
import { sessionTicket } from '../src/agent/session-ticket.ts';

const ENGINES: { readonly [name: string]: BrowserType } = { chromium, firefox, webkit };
const engineName = process.env['FWA_BROWSER'] ?? 'chromium';
const WAIT_MS = 60_000;

let host: Host;

before(async () => {
  host = await startHost('web-client', 'scripted');
});

after(async () => {
  await host?.close();
});

async function objects(): Promise<{ readonly named: readonly string[]; readonly reached: number }> {
  return (await (await fetch(`${host.origin()}/test/objects`)).json()) as { named: string[]; reached: number };
}

/** The page's script and stylesheets, as it names them. */
function pageFiles(html: string): { readonly script: string; readonly styles: readonly string[] } {
  const script = /<script type="module" src="([^"]+)"><\/script>/.exec(html)?.[1];
  assert.ok(script !== undefined, 'the page names its script');
  return { script, styles: [...html.matchAll(/<link rel="stylesheet" href="([^"]+)">/g)].map((match) => match[1] ?? '') };
}

test('21.4 on Cloudflare: the Worker sends the page at a session\'s address, under a policy that names its inline script by hash, and creates no object for it', async () => {
  const before = await objects();
  const answer = await fetch(`${host.origin()}/sessions/web/`);
  assert.equal(answer.status, 200);
  assert.equal(answer.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(answer.headers.get('cache-control'), 'no-store');
  assert.equal(answer.headers.get('x-content-type-options'), 'nosniff');
  const policy = answer.headers.get('content-security-policy') ?? '';
  assert.match(policy, /^default-src 'none'; script-src 'self' 'sha256-[A-Za-z0-9+/]+=*'; style-src 'self'; connect-src 'self';/);
  const html = await answer.text();
  assert.match(html, /<html lang="en" data-channel="ticket">/);
  assert.doesNotMatch(html, /importmap|IMPORT_MAP/, 'the bundle has no bare imports for a map to name');
  const files = pageFiles(html);
  assert.match(files.script, /^\/ui\/main-[A-Za-z0-9]+\.js$/);
  assert.equal(files.styles.length, 3);
  for (const style of files.styles) assert.match(style, /^\/ui\/(tokens|components|style)-[0-9a-f]{16}\.css$/);

  // Without the last slash it is sent there; it is read, and nothing else.
  const bare = await fetch(`${host.origin()}/sessions/web`, { redirect: 'manual' });
  assert.equal(bare.status, 308);
  assert.equal(bare.headers.get('location'), '/sessions/web/');
  const posted = await fetch(`${host.origin()}/sessions/web/`, { method: 'POST', body: 'x' });
  assert.equal(posted.status, 405);
  assert.equal(posted.headers.get('allow'), 'GET, HEAD');
  const head = await fetch(`${host.origin()}/sessions/web/`, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-security-policy'), policy);
  assert.deepEqual(await objects(), before, 'the page names no object');
});

test('21.4 on Cloudflare: the page\'s files are static assets of their own type, named by their content and kept, and nothing else is one', async () => {
  const files = pageFiles(await (await fetch(`${host.origin()}/sessions/web/`)).text());
  const script = await fetch(`${host.origin()}${files.script}`);
  assert.equal(script.status, 200);
  assert.equal(script.headers.get('content-type'), 'text/javascript; charset=utf-8');
  assert.equal(script.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  assert.equal(script.headers.get('x-content-type-options'), 'nosniff');
  await script.body?.cancel();
  for (const path of files.styles) {
    const style = await fetch(`${host.origin()}${path}`);
    assert.equal(style.status, 200);
    assert.equal(style.headers.get('content-type'), 'text/css; charset=utf-8');
    assert.equal(style.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    await style.body?.cancel();
  }
  for (const path of ['/', '/_headers', '/ui/', '/ui/main.js', '/ui/app/dom/main.ts', '/sessions/web/v1/channel']) {
    const answer = await fetch(`${host.origin()}${path}`);
    assert.equal(answer.status, 404, path);
    await answer.body?.cancel();
  }
});

test('21.4 on Cloudflare: asked over HTTP, the connect address answers a wrong ticket with 401 and the session\'s own with 426, naming no object either way', async () => {
  const before = await objects();
  const status = async (path: string): Promise<number> => {
    const answer = await fetch(`${host.origin()}${path}`);
    await answer.body?.cancel();
    return answer.status;
  };
  assert.equal(await status('/sessions/web/connect'), 401);
  assert.equal(await status(`/sessions/web/connect?ticket=${await sessionTicket('a-token-that-is-not-the-client-token', 'web')}`), 401);
  assert.equal(await status(await connectPath('web')), 426);
  assert.deepEqual(await objects(), before);
});

test('21.4, 32.5 on Cloudflare: in a browser, the page asks again for a token the Worker refused, and with the right one opens the session, shows the model\'s answer, and runs a command in a shell', { timeout: 300_000 }, async () => {
  const engine = ENGINES[engineName];
  if (engine === undefined) throw new Error(`FWA_BROWSER names no engine: "${engineName}"`);
  const browser: Browser = await engine.launch();
  try {
    const page = await browser.newPage();
    const problems: string[] = [];
    page.on('pageerror', (error) => problems.push(`page error: ${error.message}`));
    page.on('console', (message) => {
      if (message.type() === 'error') problems.push(`console: ${message.text()}`);
    });
    await page.goto(`${host.origin()}/sessions/web/#token=not-the-client-token`);
    await page.locator('#gate-problem', { hasText: 'Wrong token. Paste the client token this deployment was given.' }).waitFor({ timeout: WAIT_MS });
    assert.equal(await page.getAttribute('#gate-token', 'aria-invalid'), 'true');
    assert.equal(new URL(page.url()).hash, '', 'the token is taken out of the address');
    // The refused socket and the probe after it are failures the browser reports, as it should: they are the test's.
    problems.length = 0;

    await page.fill('#gate-token', CLIENT_TOKEN);
    await page.click('#gate-form button[type="submit"]');
    await page.waitForSelector('#app:not([hidden])', { timeout: WAIT_MS });
    await page.fill('#input', JSON.stringify([reply(say('Hello from the Worker.'))]));
    await page.click('#send');
    await page.locator('#items .msg-agent', { hasText: 'Hello from the Worker.' }).waitFor({ timeout: WAIT_MS });

    // A reload opens the session again with the token the tab holds, and shows what it showed.
    await page.reload();
    await page.locator('#items .msg-agent', { hasText: 'Hello from the Worker.' }).waitFor({ timeout: WAIT_MS });

    // Ctrl+` opens a shell (32.5) in the main agent's working tree, run in the facet; a command's directory is kept for the next.
    await page.focus('#input');
    await page.keyboard.press('Control+`');
    await page.waitForSelector('#shell-panel .fwa-terminal-input:focus', { timeout: WAIT_MS });
    assert.equal(await page.textContent('#shell-panel .fwa-terminal-prompt'), 'main /workspace $');
    const input = page.locator('#shell-panel .fwa-terminal-input');
    await input.fill('mkdir -p notes && cd notes && echo from the shell > said.txt && cat said.txt');
    await input.press('Enter');
    await page.locator('#shell-panel .fwa-shell-line--end', { hasText: 'exit 0' }).waitFor({ timeout: WAIT_MS });
    assert.equal(await page.textContent('#shell-panel .fwa-shell-line--output'), 'from the shell');
    assert.equal(await page.textContent('#shell-panel .fwa-terminal-prompt'), 'main /workspace/notes $');
    assert.deepEqual(problems, []);
  } finally {
    await browser.close();
  }
});
