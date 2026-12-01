// The web client as `fwa serve` sends it (design 5.1 `ui-web`, 21.4, A3),
// driven in Chromium by Playwright against a real server and a session run by
// the scripted model: the terminal shows the program runs, live and after a
// reload; the file tree shows the agent's files and opens one read-only; and
// the page speaks the client protocol over the WebSocket only, with no error
// in its console.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import type { Page } from 'playwright';
import { client } from '@fwa/codec';
import { MAIN_AGENT } from '@fwa/runtime';
import { call, reply, say, scriptedProvider } from '../src/index.ts';
import { TOKEN, serve } from '../test/server-support.ts';
import { settled } from '../test/support.ts';

/**
 * The page's document, as the functions passed to `waitForFunction` see it. They
 * are functions, not strings: the page's policy allows no `eval`, which a string
 * predicate needs. This test is compiled without the DOM's types.
 */
interface InPage {
  readonly document: {
    querySelectorAll(selector: string): { readonly length: number };
    querySelector(selector: string): { readonly textContent: string | null } | null;
  };
}

const WAIT_MS = 30_000;

async function runs(page: Page): Promise<readonly { readonly source: string; readonly output: string; readonly end: string }[]> {
  return page.$$eval('#terminal-screen .run', (nodes) =>
    nodes.map((node) => ({
      source: node.querySelector('.run-source')?.textContent ?? '',
      output: node.querySelector('.run-output')?.textContent ?? '',
      end: node.querySelector('.run-end')?.textContent ?? '',
    })),
  );
}

test('5.1, 21.4: the web client shows the terminal and the file tree over the WebSocket, live and after a reload, with no console errors', async () => {
  const scripted = scriptedProvider('anthropic', [
    reply(call('c1', 'shell', { command: 'mkdir -p src && printf "alpha\\nbeta\\n" > src/words.txt && echo written' })),
    reply(call('c2', 'shell', { command: 'cat src/missing.txt' })),
    reply(call('c3', 'write_file', { path: 'README.md', content: 'Read me.\n' })),
    reply(say('Done.')),
    reply(call('c4', 'shell', { command: 'echo live from the second turn' })),
    reply(say('Again.')),
  ]);
  const served = await serve('web-client', scripted.provider);
  const browser = await chromium.launch();
  try {
    const sent = await fetch(`${served.base}/v2/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: client.sendRequest.encode({ text: 'Make the files.', priority: 'Next' }),
    });
    assert.equal(sent.status, 204);
    await settled(served.opened);

    const page = await browser.newPage();
    const problems: string[] = [];
    const httpCalls: string[] = [];
    const sockets: string[] = [];
    page.on('console', (entry) => {
      if (entry.type() === 'error' || entry.type() === 'warning') problems.push(`${entry.type()}: ${entry.text()}`);
    });
    page.on('pageerror', (error) => problems.push(`page error: ${error.message}`));
    page.on('request', (request) => {
      if (new URL(request.url()).pathname.startsWith('/v2/')) httpCalls.push(request.url());
    });
    page.on('websocket', (socket) => sockets.push(socket.url()));

    await page.goto(`${served.base}/#token=${TOKEN}`);
    await page.waitForSelector('#app:not([hidden])', { timeout: WAIT_MS });
    assert.doesNotMatch(page.url(), /token/, 'the token is taken out of the address');

    // The terminal: each run, what it wrote, and how it ended.
    await page.click('#tab-terminal');
    await page.waitForFunction(() => (globalThis as unknown as InPage).document.querySelectorAll('#terminal-screen .run').length === 2, undefined, { timeout: WAIT_MS });
    const before = await runs(page);
    assert.match(before[0]?.source ?? '', /^\$ mkdir -p src && printf/);
    assert.match(before[0]?.output ?? '', /written/);
    assert.equal(before[0]?.end, 'exit 0');
    assert.match(before[1]?.source ?? '', /^\$ cat src\/missing\.txt/);
    assert.match(before[1]?.output ?? '', /exit code [1-9]/);
    assert.equal(before[1]?.end, 'failed');
    assert.equal(await page.isHidden('#conversation'), true);

    // A message sent from the page starts a run, which the open terminal shows as it is recorded.
    await page.fill('#input', 'Once more.');
    await page.click('#composer button[type="submit"]');
    await page.waitForFunction(() => (globalThis as unknown as InPage).document.querySelectorAll('#terminal-screen .run').length === 3 && (globalThis as unknown as InPage).document.querySelector('#terminal-screen .run:last-child .run-end')?.textContent === 'exit 0', undefined, {
      timeout: WAIT_MS,
    });
    assert.match((await runs(page))[2]?.output ?? '', /live from the second turn/);
    await settled(served.opened);

    // The file tree: the workspace opened, a directory opened by hand, a file shown read-only.
    await page.click('#tab-files');
    await page.waitForSelector('#tree .entry-name:text-is("README.md")', { timeout: WAIT_MS });
    const names = await page.$$eval('#tree .entry-name', (nodes) => nodes.map((node) => node.textContent));
    assert.ok(names.includes('workspace') && names.includes('src') && names.includes('README.md'), names.join(', '));
    assert.ok(!names.includes('words.txt'), 'a closed directory is not listed');
    await page.click('#tree .entry:has(.entry-name:text-is("src"))');
    await page.waitForSelector('#tree .entry-name:text-is("words.txt")', { timeout: WAIT_MS });
    await page.click('#tree .entry:has(.entry-name:text-is("words.txt"))');
    await page.waitForFunction(() => (globalThis as unknown as InPage).document.querySelector('#viewer-content')?.textContent === 'alpha\nbeta\n', undefined, { timeout: WAIT_MS });
    assert.match((await page.textContent('#viewer-title')) ?? '', /^\/workspace\/src\/words\.txt — 11 B$/);
    assert.equal(await page.getAttribute('#viewer-content', 'contenteditable'), null, 'the file is not editable');
    assert.equal(await page.isHidden('#composer'), true);

    // A reload shows what the tab before it showed (A3).
    await page.reload();
    await page.waitForSelector('#app:not([hidden])', { timeout: WAIT_MS });
    await page.click('#tab-terminal');
    await page.waitForFunction(() => (globalThis as unknown as InPage).document.querySelectorAll('#terminal-screen .run').length === 3, undefined, { timeout: WAIT_MS });
    assert.deepEqual((await runs(page)).map((run) => run.end), ['exit 0', 'failed', 'exit 0']);

    // Everything went over the WebSocket; the page made no request to the HTTP routes.
    assert.ok(sockets.length >= 2 && sockets.every((url) => url === `ws://127.0.0.1:${served.server.port}/v2/channel`), sockets.join(', '));
    assert.deepEqual(httpCalls, []);
    assert.deepEqual(problems, []);
    // Viewing wrote nothing: the log holds the two turns and nothing else.
    assert.equal(served.opened.session.readConversation(MAIN_AGENT, 0, Number.MAX_SAFE_INTEGER).filter((entry) => entry.event.kind === 'user_message').length, 2);
  } finally {
    await browser.close();
    await served.close();
  }
});
