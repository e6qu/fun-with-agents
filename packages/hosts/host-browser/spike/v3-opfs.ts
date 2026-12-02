// Spike for assumption V3: "SQLite on OPFS works in a Worker on a sibling
// sandbox origin, persistently, ... without cross-origin isolation."
//
// Two origins are served from this process: the app, and the sandbox. The app
// page embeds a frame from the sandbox origin; the frame starts a Worker; the
// Worker opens SQLite on OPFS and counts its own visits. The sandbox origin
// forbids every connection by content security policy (section 11), so the
// SQLite binary is fetched by the app and handed over, as 7.3 says.
//
// Run with: node packages/hosts/host-browser/spike/v3-opfs.ts
// Only Chromium is installed where this was written; Firefox and Safari are
// not covered by this run.

import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
// Playwright is a tool of the machine that runs the spike, not a dependency of the project.
const { chromium } = require('playwright') as typeof import('playwright');
const sqliteDist = join(dirname(require.resolve('@sqlite.org/sqlite-wasm/package.json')), 'dist');

const SANDBOX_CSP = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'none'";

const WORKER = `
import sqlite3InitModule from './sqlite/index.mjs';
self.onmessage = async (message) => {
  const report = { crossOriginIsolated: self.crossOriginIsolated, sharedArrayBuffer: typeof SharedArrayBuffer };
  try {
    const sqlite3 = await sqlite3InitModule({ wasmBinary: message.data.wasm, print: () => {}, printErr: () => {} });
    const pool = await sqlite3.installOpfsSAHPoolVfs({ name: 'fwa-spike' });
    const db = new pool.OpfsSAHPoolDb('/workspace.sqlite');
    db.exec('CREATE TABLE IF NOT EXISTS visits(at INTEGER)');
    db.exec({ sql: 'INSERT INTO visits(at) VALUES (?)', bind: [Date.now()] });
    report.visits = db.selectValue('SELECT count(*) FROM visits');
    report.sqlite = sqlite3.version.libVersion;
    db.close();
  } catch (error) {
    report.error = String(error && error.message || error);
  }
  try { await fetch('https://example.com/'); report.network = 'ALLOWED'; } catch { report.network = 'denied'; }
  // A WebSocket fails asynchronously; the policy violation it raises is what shows the policy stopped it.
  report.webSocket = await new Promise((resolve) => {
    const blocked = [];
    self.addEventListener('securitypolicyviolation', (event) => blocked.push(event.blockedURI));
    let socket;
    try { socket = new WebSocket('wss://example.com/'); } catch { resolve('denied'); return; }
    socket.onopen = () => resolve('ALLOWED');
    socket.onerror = () => resolve(blocked.some((uri) => uri.startsWith('wss://example.com')) ? 'denied' : 'failed for another reason');
    setTimeout(() => resolve('no result'), 5000);
  });
  try { report.appStorage = typeof localStorage; } catch { report.appStorage = 'unavailable'; }
  self.postMessage(report);
};
`;

const FRAME = `<!doctype html><meta charset="utf-8"><script type="module" src="./frame.js"></script>`;
const FRAME_JS = `
const worker = new Worker('./worker.js', { type: 'module' });
worker.onmessage = (message) => parent.postMessage(message.data, '*');
worker.onerror = (event) => parent.postMessage({ error: 'worker error: ' + event.message }, '*');
window.addEventListener('message', (message) => worker.postMessage(message.data, [message.data.wasm]));
parent.postMessage({ ready: true }, '*');
`;

function appPage(sandboxOrigin: string): string {
  return `<!doctype html><meta charset="utf-8"><iframe id="sandbox" src="${sandboxOrigin}/frame.html"></iframe>
<script type="module">
  localStorage.setItem('app-secret', 'only the app origin can read this');
  window.addEventListener('message', async (message) => {
    if (message.data.ready) {
      const wasm = await (await fetch('/sqlite3.wasm')).arrayBuffer();
      document.getElementById('sandbox').contentWindow.postMessage({ wasm }, '*', [wasm]);
    } else {
      window.__report = message.data;
    }
  });
</script>`;
}

function serve(handler: (path: string) => { body: string | Buffer; type: string; headers?: { [name: string]: string } } | undefined): Promise<{ origin: string; close: () => void }> {
  return new Promise((resolve) => {
    const server = createServer((request, response) => {
      const found = handler((request.url ?? '/').split('?')[0] ?? '/');
      if (found === undefined) {
        response.writeHead(404).end('not found');
        return;
      }
      response.writeHead(200, { 'content-type': found.type, 'cache-control': 'no-store', ...found.headers }).end(found.body);
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({ origin: `http://127.0.0.1:${port}`, close: () => server.close() });
    });
  });
}

const csp = { 'content-security-policy': SANDBOX_CSP };
const sandbox = await serve((path) => {
  if (path === '/frame.html') return { body: FRAME, type: 'text/html', headers: csp };
  if (path === '/frame.js') return { body: FRAME_JS, type: 'text/javascript', headers: csp };
  if (path === '/worker.js') return { body: WORKER, type: 'text/javascript', headers: csp };
  if (path === '/sqlite/index.mjs') return { body: readFileSync(join(sqliteDist, 'index.mjs')), type: 'text/javascript', headers: csp };
  return undefined;
});
const app = await serve((path) => {
  if (path === '/') return { body: appPage(sandbox.origin), type: 'text/html' };
  if (path === '/sqlite3.wasm') return { body: readFileSync(join(sqliteDist, 'sqlite3.wasm')), type: 'application/wasm' };
  return undefined;
});

const browser = await chromium.launch();
const context = await browser.newContext();
const visit = async (): Promise<unknown> => {
  const page = await context.newPage();
  const problems: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') problems.push(message.text());
  });
  await page.goto(`${app.origin}/`);
  await page.waitForFunction('window.__report !== undefined', undefined, { timeout: 30_000 });
  const report = await page.evaluate('window.__report');
  await page.close();
  return { report, problems };
};

const first = await visit();
const second = await visit();
console.log(JSON.stringify({ browser: `chromium ${browser.version()}`, app: app.origin, sandbox: sandbox.origin, first, second }, null, 2));
await browser.close();
app.close();
sandbox.close();
