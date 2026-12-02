// The web client as `fwa serve` sends it (design 5.1 `ui-web`, 21.4, A3),
// driven in Chromium by Playwright against a real server and a session run by
// the scripted model: the terminal shows the program runs, live and after a
// reload; the file tree shows the agent's files and opens one read-only; and
// the page speaks the client protocol over the WebSocket only, with no error
// in its console. And, with the WebSocket routed through the test, what the
// page does when the connection, the server or the token fails it.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import type { Page, WebSocketRoute } from 'playwright';
import { none } from '@fwa/core';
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
    const sent = await fetch(`${served.base}/v3/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: client.sendRequest.encode({ text: 'Make the files.', images: [], priority: 'Next', trace: none }),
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
      if (new URL(request.url()).pathname.startsWith('/v3/')) httpCalls.push(request.url());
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
    assert.ok(sockets.length >= 2 && sockets.every((url) => url === `ws://127.0.0.1:${served.server.port}/v3/channel`), sockets.join(', '));
    assert.deepEqual(httpCalls, []);
    assert.deepEqual(problems, []);
    // Viewing wrote nothing: the log holds the two turns and nothing else.
    assert.equal(served.opened.session.readConversation(MAIN_AGENT, 0, Number.MAX_SAFE_INTEGER).filter((entry) => entry.event.kind === 'user_message').length, 2);
  } finally {
    await browser.close();
    await served.close();
  }
});

// --- what the page does when the channel fails it ------------------------------------------------------

/** A message of the client protocol's channel, as JSON. */
interface Message {
  readonly kind: string;
  readonly id?: number;
  readonly [field: string]: unknown;
}

interface Connection {
  /** What the page sent on it, in order. */
  readonly calls: Message[];
  readonly page: WebSocketRoute;
}

/**
 * Stands between the page and the server's channel, as a network or a server
 * that misbehaves would. By default it passes everything on.
 */
class Wire {
  readonly connections: Connection[] = [];
  /** How each next connection is met, in order: as a server that cannot be reached, or one that refuses the token. Then passed on. */
  readonly plan: ('Unreachable' | 'Unauthorized')[] = [];
  /** A reply given in the server's place to a call of the page; undefined passes the call on. */
  answer: (call: Message) => Message | undefined = () => undefined;
  /** What the page is given in place of a reply of the server. */
  rewrite: (reply: Message) => readonly Message[] = (reply) => [reply];
  /** While set, the server's Welcome waits. */
  holdWelcome = false;
  private readonly heldWelcomes: (() => void)[] = [];

  connect(page: WebSocketRoute): void {
    const connection: Connection = { calls: [], page };
    this.connections.push(connection);
    const plan = this.plan.shift();
    if (plan === 'Unreachable') {
      void page.close({ code: 1011, reason: 'the test made the server unreachable' });
      return;
    }
    if (plan === 'Unauthorized') {
      page.onMessage((text) => {
        connection.calls.push(JSON.parse(String(text)) as Message);
        page.send(JSON.stringify({ kind: 'Refused', id: 0, error: { kind: 'Unauthorized', detail: 'the test refused the token' } }));
        void page.close({ code: 1008, reason: 'the token was refused' });
      });
      return;
    }
    const server = page.connectToServer();
    page.onMessage((text) => {
      const call = JSON.parse(String(text)) as Message;
      connection.calls.push(call);
      const instead = this.answer(call);
      if (instead === undefined) server.send(text);
      else page.send(JSON.stringify(instead));
    });
    server.onMessage((text) => {
      const reply = JSON.parse(String(text)) as Message;
      const deliver = (): void => {
        for (const given of this.rewrite(reply)) page.send(JSON.stringify(given));
      };
      if (reply.kind === 'Welcome' && this.holdWelcome) this.heldWelcomes.push(deliver);
      else deliver();
    });
  }

  releaseWelcomes(): void {
    this.holdWelcome = false;
    for (const deliver of this.heldWelcomes.splice(0)) deliver();
  }

  /** Ends the connection the page has now, as a network that drops it would. */
  drop(): void {
    void this.last().page.close({ code: 1001, reason: 'the test dropped the connection' });
  }

  last(): Connection {
    const last = this.connections.at(-1);
    assert.ok(last !== undefined, 'the page has opened no connection');
    return last;
  }
}

async function until(what: string, check: () => boolean): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > WAIT_MS) throw new Error(`${what} did not happen within ${WAIT_MS} ms`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const text = (page: Page, selector: string): Promise<string> => page.locator(selector).innerText();

test('21.4, A4: the web client says what failed and recovers: an unreachable server, a refused token, a tree or file that cannot be read, a graph that stopped, an abort while connecting, events out of order (third review, B1 to B3, B5, B6, G2)', async () => {
  const scripted = scriptedProvider('anthropic', [reply(call('c1', 'shell', { command: 'mkdir -p src && printf "alpha\\n" > src/a.txt' })), reply(say('Done.'))]);
  const served = await serve('web-client-failures', scripted.provider);
  const browser = await chromium.launch();
  try {
    const sent = await fetch(`${served.base}/v3/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: client.sendRequest.encode({ text: 'Make a file.', images: [], priority: 'Next', trace: none }),
    });
    assert.equal(sent.status, 204);
    await settled(served.opened);
    const info = served.service.info();

    const page = await browser.newPage();
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const wire = new Wire();
    await page.routeWebSocket(/\/v3\/channel$/, (socket) => wire.connect(socket));

    // G2: the server cannot be reached at first. The page says so and tries again with the token it holds, asking for nothing.
    wire.plan.push('Unreachable');
    await page.goto(`${served.base}/#token=${TOKEN}`);
    await page.locator('#gate-problem', { hasText: 'cannot be reached' }).waitFor({ timeout: WAIT_MS });
    await page.waitForSelector('#app:not([hidden])', { timeout: WAIT_MS });
    assert.equal(await page.inputValue('#gate-token'), '', 'the token was not asked for again');

    // B3: the root of the tree cannot be read. The tree says why, in place of "Reading…"; Refresh reads it again.
    wire.answer = (call) => (call.kind === 'Files' && call['path'] === '/' ? { kind: 'Refused', id: call.id ?? 0, error: { kind: 'BadRequest', detail: 'the test refused this listing' } } : undefined);
    await page.click('#tab-files');
    await page.locator('#tree', { hasText: 'the test refused this listing' }).waitFor({ timeout: WAIT_MS });
    assert.doesNotMatch(await text(page, '#tree'), /Reading/);
    wire.answer = () => undefined;
    await page.click('#files-refresh');
    await page.click('#tree .entry:has(.entry-name:text-is("src"))');
    await page.waitForSelector('#tree .entry-name:text-is("a.txt")', { timeout: WAIT_MS });

    // B2: a file is being read when the tree is read afresh. The file is read again and shown, not left "reading…".
    const heldFiles: Message[] = [];
    wire.rewrite = (reply) => {
      if (reply.kind === 'Answer' && (reply['answer'] as Message).kind === 'File') {
        heldFiles.push(reply);
        return [];
      }
      return [reply];
    };
    await page.click('#tree .entry:has(.entry-name:text-is("a.txt"))');
    await until('the first read of the file', () => heldFiles.length === 1);
    assert.match(await text(page, '#viewer-title'), /reading…$/);
    await page.click('#files-refresh');
    await until('the file to be read again after Refresh', () => heldFiles.length === 2);
    wire.rewrite = (reply) => [reply];
    for (const held of heldFiles) wire.last().page.send(JSON.stringify(held));
    await page.waitForFunction(() => (globalThis as unknown as InPage).document.querySelector('#viewer-content')?.textContent === 'alpha\n', undefined, { timeout: WAIT_MS });
    assert.equal(await text(page, '#viewer-title'), '/workspace/src/a.txt — 6 B');
    await page.click('#tab-conversation');

    // B5: after a dropped connection the graph's follow is refused. That stays said while the conversation goes on.
    let graphRefused = false;
    wire.answer = (call) => {
      if (call.kind !== 'Follow' || call['conversation'] !== info.directory || graphRefused) return undefined;
      graphRefused = true;
      return { kind: 'Refused', id: call.id ?? 0, error: { kind: 'BadRequest', detail: 'the test refused the graph' } };
    };
    const caughtUp = new Set<number>();
    wire.rewrite = (reply) => {
      if (reply.kind === 'Frame' && (reply['frame'] as Message).kind === 'CaughtUp') caughtUp.add(reply.id ?? 0);
      return [reply];
    };
    const before = wire.connections.length;
    wire.drop();
    await until('the graph to be refused on a new connection', () => graphRefused && wire.connections.length > before);
    const mainFollow = (connection: Connection): Message | undefined => connection.calls.find((sent) => sent.kind === 'Follow' && sent['conversation'] === info.main);
    await until('the conversation to catch up again', () => caughtUp.has(mainFollow(wire.last())?.id ?? -1));
    await page.locator('#status', { hasText: 'The graph cannot be followed: the test refused the graph' }).waitFor({ timeout: WAIT_MS });
    await page.waitForTimeout(500);
    assert.match(await text(page, '#status'), /The graph cannot be followed: the test refused the graph/, 'the conversation catching up did not wipe it');
    wire.answer = () => undefined;

    // B1: another conversation is opened while the connection is being opened again. The one left is never followed.
    wire.holdWelcome = true;
    const dropped = wire.connections.length;
    wire.drop();
    await until('a new connection', () => wire.connections.length > dropped && wire.last().calls.some((sent) => sent.kind === 'Hello'));
    const opening = wire.last();
    await page.click('#conversations .apart button');
    wire.releaseWelcomes();
    await until('the directory to be followed', () => opening.calls.some((sent) => sent.kind === 'Follow' && sent['conversation'] === info.directory));
    await page.waitForTimeout(500);
    assert.equal(mainFollow(opening), undefined, 'the conversation left while connecting was not followed');
    assert.equal(await text(page, '#title'), info.directory);

    // G2: the server refuses the token in the middle of the session. The page asks for it again, says why, and goes on once given it.
    wire.plan.push('Unauthorized');
    wire.drop();
    await page.locator('#gate-problem', { hasText: 'refused that token (the test refused the token)' }).waitFor({ timeout: WAIT_MS });
    assert.equal(await page.isHidden('#app'), true);
    assert.equal(await page.evaluate(() => (globalThis as unknown as { sessionStorage: { getItem(key: string): string | null } }).sessionStorage.getItem('fwa.token')), null, 'the refused token is forgotten');
    await page.fill('#gate-token', TOKEN);
    await page.click('#gate-form button[type="submit"]');
    await page.waitForSelector('#app:not([hidden])', { timeout: WAIT_MS });
    // The graph, which had stopped, is followed again: its refusal is no longer said, and it lists the conversations.
    await page.waitForFunction(() => !((globalThis as unknown as InPage).document.querySelector('#status')?.textContent ?? '').includes('graph'), undefined, { timeout: WAIT_MS });
    const main = `#conversations .conversation:has(.conversation-id:text-is("${info.main}"))`;
    await page.waitForSelector(main, { timeout: WAIT_MS });

    // B6: an event comes twice. The view stops and says so rather than show the conversation wrongly; opening it again reads it afresh.
    let doubled = false;
    wire.rewrite = (reply) => {
      const frame = reply['frame'] as Message | undefined;
      if (reply.kind !== 'Frame' || frame?.kind !== 'Event' || frame['conversation'] !== info.main || doubled) return [reply];
      doubled = true;
      return [reply, reply];
    };
    await page.click(main);
    await page.locator('#status', { hasText: 'expected event 1, was given event 0' }).waitFor({ timeout: WAIT_MS });
    wire.rewrite = (reply) => [reply];
    await page.click(main);
    await page.locator('#items .item.assistant', { hasText: 'Done.' }).waitFor({ timeout: WAIT_MS });
    assert.equal(await text(page, '#status'), '');

    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await served.close();
  }
});
