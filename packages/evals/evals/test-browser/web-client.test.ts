// The web client as `fwa serve` sends it (design 5.1 `ui-web`, 21.4, 32.3,
// A3), driven in Chromium (or the engine FWA_BROWSER names) by Playwright against a real server and a session
// run by the scripted model: the bottom panel shows the agent's runs, live and
// after a reload, and ↗ on a tool line opens its run while Go to call comes
// back; the Files side bar lists the agent's files and opens one read-only in
// a tab; the centre's tabs, the usage popover, the hover card and the phone's
// bottom bar do what they say; and the page speaks the client protocol over
// the WebSocket only, with no error in its console. And, with the WebSocket
// routed through the test, what the page does when the connection, the
// server or the token fails it.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { engine } from './engine.ts';
import type { Page, WebSocketRoute } from 'playwright';
import { hashBytes, none } from '@fwa/core';
import type { ImageRef } from '@fwa/core';
import { client, parseJson } from '@fwa/codec';
import type { ModelProvider } from '@fwa/ports';
import { MAIN_AGENT } from '@fwa/runtime';
import { DEFAULT_EXAMPLE, call, exampleConfig, heldProvider, reply, say, scriptedProvider, scriptedProviderByAgent } from '../src/index.ts';
import { TOKEN, serve } from '../test/server-support.ts';
import { settled } from '../test/support.ts';

/**
 * The page's document, as the functions passed to `waitForFunction` see it. They
 * are functions, not strings: the page's policy allows no `eval`, which a string
 * predicate needs. This test is compiled without the DOM's types.
 */
interface InPage {
  readonly document: {
    readonly activeElement: { readonly id: string; readonly className: string; getAttribute(name: string): string | null; closest(selector: string): unknown } | null;
    querySelectorAll(selector: string): { readonly length: number };
    querySelector(selector: string): { readonly textContent: string | null; getAttribute(name: string): string | null } | null;
  };
  readonly location: { readonly hash: string };
}

const WAIT_MS = 30_000;
const RUN_TABS = '#panel [role="tablist"][aria-label="Runs"] [role="tab"]';


interface ShownRun {
  readonly prompt: string;
  readonly text: string;
  readonly end: string;
  readonly marked: boolean;
}

/** The runs of the command the panel shows: each run's prompt, its text and how it ended. */
async function shownRuns(page: Page): Promise<readonly ShownRun[]> {
  return page.$$eval('#run-panel .fwa-run', (nodes) =>
    nodes.map((node) => ({
      prompt: node.querySelector('.fwa-run-prompt')?.textContent ?? '',
      text: node.querySelector('pre')?.textContent ?? '',
      end: node.querySelector('.fwa-run-end')?.textContent ?? '',
      marked: node.classList.contains('fwa-run--marked'),
    })),
  );
}

/** How the last run of each command ended, as its tab says it to a screen reader. */
async function tabEnds(page: Page): Promise<readonly string[]> {
  return page.$$eval(RUN_TABS, (tabs) => tabs.map((tab) => /, (exit -?\d+|running|failed)(, new run)?/.exec(tab.textContent ?? '')?.[1] ?? tab.textContent ?? ''));
}

/** The name of a control: its own label, or the tooltip that names it. */
async function nameOf(page: Page, selector: string): Promise<string> {
  return page.locator(selector).evaluate((element) => {
    const by = element.getAttribute('aria-labelledby');
    const label = by === null ? null : (element.ownerDocument.getElementById(by)?.textContent ?? null);
    return (label ?? element.getAttribute('aria-label') ?? element.textContent ?? '').trim();
  });
}

async function activeId(page: Page): Promise<string> {
  return page.evaluate(() => (globalThis as unknown as InPage).document.activeElement?.id ?? '');
}

const agentRow = (id: string): string => `#left [role="treeitem"][data-key="${id}"] > .fwa-tree-row`;
const fileRow = (path: string): string => `#left [role="treeitem"][data-key="${path}"] > .fwa-tree-row`;

test('5.1, 21.4, 32.4, 32.5, UI3: the web client shows the runs in the panel and the files in the side bar over the WebSocket, live and after a reload, with no console errors; ↗ opens a run and Go to call comes back; Enter sends and Shift+Enter starts a new line', async () => {
  const scripted = scriptedProvider('anthropic', [
    reply(call('c1', 'shell', { command: 'mkdir -p src && printf "alpha\\nbeta\\n" > src/words.txt && echo written' })),
    reply(call('c2', 'shell', { command: 'cat src/missing.txt' })),
    reply(call('c3', 'write_file', { path: 'README.md', content: 'Read me.\n' })),
    reply(say('Done.')),
    reply(call('c4', 'shell', { command: 'echo live from the second turn' })),
    reply(say('Again.')),
  ]);
  const served = await serve('web-client', scripted.provider);
  const browser = await engine.launch();
  try {
    const sent = await fetch(`${served.base}/v3/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: client.sendRequest.encode({ text: 'Make the files.', images: [], priority: 'Next', trace: none }),
    });
    assert.equal(sent.status, 204);
    await settled(served.opened);

    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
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
    assert.equal(await page.getAttribute('#app', 'data-panel'), 'closed', 'the panel starts closed');

    // ↗ on the first shell line opens the panel on that command's run, marked, with the focus on its tab.
    const firstLine = page.locator('#items .fwa-tool', { has: page.locator('.fwa-tool-run') }).first();
    await firstLine.waitFor({ timeout: WAIT_MS });
    const key = (await firstLine.getAttribute('data-key')) ?? '';
    assert.match(await nameOf(page, '#items .fwa-tool-run >> nth=0'), /^Open run: /);
    await firstLine.locator('.fwa-tool-run').click();
    await page.waitForSelector('#run-panel .fwa-run--marked', { timeout: WAIT_MS });
    assert.equal(await page.getAttribute('#app', 'data-panel'), 'open');
    assert.equal(await page.getAttribute('#toggle-panel', 'aria-pressed'), 'true');
    assert.equal(await page.evaluate(() => (globalThis as unknown as InPage).document.activeElement?.getAttribute('role')), 'tab', 'the focus is on the run\'s tab');
    assert.equal(await page.locator(RUN_TABS).count(), 2, 'one tab for each command');
    const first = await shownRuns(page);
    assert.match(first[0]?.prompt ?? '', /^\$ mkdir -p src && printf/);
    assert.match(first[0]?.text ?? '', /written/);
    assert.equal(first[0]?.end, 'exit 0');
    assert.equal(first[0]?.marked, true);
    assert.deepEqual(await tabEnds(page), ['exit 1', 'exit 0'], 'the newest command first');

    // Go to call: back to the tool line, marked for a moment, with the focus on it.
    await page.locator('#run-panel .fwa-run-tool').first().click();
    await page.waitForFunction((wanted) => ((globalThis as unknown as InPage).document.activeElement?.closest(`.fwa-tool[data-key="${wanted}"]`) ?? null) !== null, key, { timeout: WAIT_MS });
    assert.equal(await page.getAttribute('#chat-panel', 'hidden'), null, 'the chat is shown');

    // The other command: its run, how it failed.
    await page.locator(RUN_TABS).nth(0).click();
    const second = await shownRuns(page);
    assert.match(second[0]?.prompt ?? '', /^\$ cat src\/missing\.txt/);
    assert.match(second[0]?.end ?? '', /^exit [1-9]/);

    // A message sent from the page starts a run, which the open panel shows as it is recorded. Shift+Enter
    // starts a new line in it and sends nothing; Enter sends it.
    await page.fill('#input', 'Once');
    await page.focus('#input');
    await page.keyboard.press('Shift+Enter');
    await page.keyboard.type('more.');
    assert.equal(await page.inputValue('#input'), 'Once\nmore.');
    assert.equal(await page.locator(RUN_TABS).count(), 2, 'nothing was sent yet');
    await page.keyboard.press('Enter');
    await page.waitForFunction((tabs) => (globalThis as unknown as InPage).document.querySelectorAll(tabs).length === 3, RUN_TABS, { timeout: WAIT_MS });
    await page.waitForFunction((tabs) => /, exit 0(, new run)?/.test((globalThis as unknown as InPage).document.querySelector(tabs)?.textContent ?? ''), RUN_TABS, { timeout: WAIT_MS });
    await page.locator(RUN_TABS).nth(0).click();
    assert.match((await shownRuns(page))[0]?.text ?? '', /live from the second turn/);
    await settled(served.opened);

    // The Files side bar: the workspace open, a directory opened by hand, a file shown read-only in a tab of its own.
    await page.keyboard.press('Alt+2');
    await page.waitForSelector(fileRow('/workspace/README.md'), { timeout: WAIT_MS });
    assert.equal(await page.getAttribute('#strip-files', 'aria-pressed'), 'true');
    assert.equal(await page.getAttribute('#left', 'aria-label'), 'Files');
    assert.equal(await page.locator(fileRow('/workspace/src/words.txt')).count(), 0, 'a closed directory is not listed');
    await page.click(fileRow('/workspace/src'));
    await page.waitForSelector(fileRow('/workspace/src/words.txt'), { timeout: WAIT_MS });
    await page.click(fileRow('/workspace/src/words.txt'));
    await page.waitForFunction(() => (globalThis as unknown as InPage).document.querySelector('.centre-panel:not([hidden]) .file-content')?.textContent === 'alpha\nbeta\n', undefined, { timeout: WAIT_MS });
    assert.equal(await page.textContent('.centre-panel:not([hidden]) .view-path'), '/workspace/src/words.txt');
    assert.equal(await page.textContent('.centre-panel:not([hidden]) .view-meta'), '11 bytes');
    assert.equal(await page.getAttribute('.centre-panel:not([hidden]) .file-content', 'contenteditable'), null, 'the file is not editable');
    assert.equal(await page.isHidden('#chat-panel'), true);
    assert.equal(await page.evaluate(() => (globalThis as unknown as InPage).location.hash), '#agent/main/file/workspace/src/words.txt');

    // A reload shows what the tab before it showed (A3): the file's tab, and the same runs.
    await page.reload();
    await page.waitForSelector('#app:not([hidden])', { timeout: WAIT_MS });
    await page.waitForFunction(() => (globalThis as unknown as InPage).document.querySelector('.centre-panel:not([hidden]) .file-content')?.textContent === 'alpha\nbeta\n', undefined, { timeout: WAIT_MS });
    await page.click('#toggle-panel');
    await page.waitForFunction((tabs) => (globalThis as unknown as InPage).document.querySelectorAll(tabs).length === 3, RUN_TABS, { timeout: WAIT_MS });
    assert.deepEqual(await tabEnds(page), ['exit 0', 'exit 1', 'exit 0']);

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

// --- the centre's tabs, the usage popover, the hover card and the phone --------------------------------

const BRIEF = {
  role: 'implementer',
  objective: 'Write tests/test_greet.py.',
  context: [{ kind: 'Note', text: 'Plain Python.' }],
  boundaries: { kind: 'WriteScope', paths: ['/workspace/tests'] },
  output: { kind: 'Text' },
  acceptance: [{ kind: 'ModelJudged', name: 'tested', criterion: 'The file is there.' }],
  step_cap: 5,
  budget: { tokens: 20000, spend_micro_usd: 500000, wall_ms: 60000 },
};

function workbenchProvider(): ModelProvider {
  return scriptedProviderByAgent('anthropic', {
    main: [
      // In the working directory, which is there: write_file makes no directories, and Changes list only what changed.
      reply(call('m1', 'write_file', { path: 'greet.py', content: 'def greet(name):\n    return "hello, " + name\n' })),
      reply(call('m2', 'spawn', BRIEF)),
      reply(call('m3', 'wait', { children: ['main.1'] })),
      reply(say('Done.')),
    ],
    'main.1': [reply(say('Written.'))],
  }).provider;
}

test('32.3: the centre\'s tabs open a diff and a view beside the chat, each with an address, and close with Alt+W; the usage popover and the hover card show what the session spent and who an agent is', async () => {
  const served = await serve('web-workbench', workbenchProvider());
  const browser = await engine.launch();
  try {
    const sent = await fetch(`${served.base}/v3/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: client.sendRequest.encode({ text: 'Write the module and have it tested.', images: [], priority: 'Next', trace: none }),
    });
    assert.equal(sent.status, 204);
    await settled(served.opened, 120_000);
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const problems: string[] = [];
    page.on('pageerror', (error) => problems.push(`page error: ${error.message}`));
    await page.goto(`${served.base}/#token=${TOKEN}`);
    await page.waitForSelector('#app:not([hidden])', { timeout: WAIT_MS });
    await page.locator('#items .msg-agent', { hasText: 'Done.' }).waitFor({ timeout: WAIT_MS });

    // +N −M on the write opens its diff in a tab beside the chat.
    await page.locator('#items .fwa-tool-stat').first().click();
    const selected = '#centre-tabs [role="tab"][aria-selected="true"]';
    await page.locator(selected, { hasText: 'greet.py' }).waitFor({ timeout: WAIT_MS });
    await page.waitForSelector('.centre-panel:not([hidden]) .fwa-diff', { timeout: WAIT_MS });
    assert.match(await page.evaluate(() => (globalThis as unknown as InPage).location.hash), /^#agent\/main\/diff\/.*greet\.py$/);
    assert.equal(await page.getAttribute('#tab-chat', 'aria-selected'), 'false');
    // Back is the chat again, Forward the diff.
    await page.goBack();
    await page.waitForFunction(() => (globalThis as unknown as InPage).document.querySelector('#tab-chat')?.getAttribute('aria-selected') === 'true', undefined, { timeout: WAIT_MS });
    assert.equal(await page.isVisible('#chat-panel'), true);
    await page.goForward();
    await page.locator(selected, { hasText: 'greet.py' }).waitFor({ timeout: WAIT_MS });

    // "+" opens a view as another tab.
    await page.click('#open-view button[aria-haspopup]');
    await page.click('#open-view [role="menuitem"][data-id="Graph"]');
    await page.locator(selected, { hasText: 'Graph' }).waitFor({ timeout: WAIT_MS });
    assert.equal(await page.evaluate(() => (globalThis as unknown as InPage).location.hash), '#agent/main/graph');
    await page.waitForSelector('.centre-panel:not([hidden]) .fwa-graph-node', { timeout: WAIT_MS });
    assert.equal(await page.locator('#centre-tabs [role="tab"]').count(), 3);
    // Alt+W closes the tab shown; the one before it is shown; the chat cannot be closed.
    await page.keyboard.press('Alt+w');
    await page.locator(selected, { hasText: 'greet.py' }).waitFor({ timeout: WAIT_MS });
    await page.keyboard.press('Alt+w');
    await page.waitForFunction(() => (globalThis as unknown as InPage).document.querySelector('#tab-chat')?.getAttribute('aria-selected') === 'true', undefined, { timeout: WAIT_MS });
    await page.keyboard.press('Alt+w');
    assert.equal(await page.locator('#centre-tabs [role="tab"]').count(), 1);

    // The usage popover: every agent's tokens and cost, and the total; Escape gives the focus back.
    await page.waitForSelector('#status-usage:not([hidden])', { timeout: WAIT_MS });
    assert.match((await page.textContent('#status-usage')) ?? '', /tokens/);
    await page.click('#status-usage');
    const popover = page.locator('.usage-popover');
    await popover.waitFor({ state: 'visible', timeout: WAIT_MS });
    assert.equal(await page.getAttribute('#status-usage', 'aria-expanded'), 'true');
    const agents = await popover.locator('tbody tr').allTextContents();
    assert.ok(agents.some((row) => row.startsWith('main.1')) && agents.some((row) => row.startsWith('Total')), agents.join(' | '));
    await page.keyboard.press('Escape');
    await popover.waitFor({ state: 'hidden', timeout: WAIT_MS });
    assert.equal(await activeId(page), 'status-usage');

    // The hover card: who an agent is, on the pointer resting on it or the keyboard reaching it; Escape hides it.
    const card = page.locator('.fwa-hovercard');
    await page.hover(agentRow('main.1'));
    await card.waitFor({ state: 'visible', timeout: WAIT_MS });
    assert.match((await card.textContent()) ?? '', /main\.1/);
    assert.match((await card.textContent()) ?? '', /Role\s*implementer/);
    await page.mouse.move(700, 450);
    await card.waitFor({ state: 'hidden', timeout: WAIT_MS });
    await page.focus('#left [role="treeitem"][tabindex="0"]');
    await page.keyboard.press('ArrowDown');
    await card.waitFor({ state: 'visible', timeout: WAIT_MS });
    const described = await page.evaluate(() => (globalThis as unknown as InPage).document.activeElement?.getAttribute('aria-describedby') ?? '');
    assert.equal(described, await card.getAttribute('id'), 'the card describes the item that has the focus');
    await page.keyboard.press('Escape');
    await card.waitFor({ state: 'hidden', timeout: WAIT_MS });
    assert.equal(await page.evaluate(() => (globalThis as unknown as InPage).document.activeElement?.getAttribute('data-key')), 'main.1', 'and the focus stays');
    assert.deepEqual(problems, []);
    await page.close();

    // The phone: one surface at a time, chosen in the bottom bar; the agent's name opens the agents in a sheet.
    const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true });
    await phone.goto(`${served.base}/#token=${TOKEN}`);
    await phone.waitForSelector('#app:not([hidden])', { timeout: WAIT_MS });
    await phone.locator('#items .msg-agent', { hasText: 'Done.' }).waitFor({ timeout: WAIT_MS });
    assert.equal(await phone.isVisible('.phonebar'), true);
    assert.equal(await phone.isHidden('#left'), true);
    assert.equal(await phone.isHidden('#strip-slot'), true);
    assert.equal(await phone.getAttribute('.phonebar [data-surface="chat"]', 'aria-current'), 'page');
    await phone.click('.phonebar [data-surface="terminal"]');
    await phone.waitForSelector('#panel:not([hidden])', { timeout: WAIT_MS });
    assert.equal(await phone.getAttribute('.phonebar [data-surface="terminal"]', 'aria-current'), 'page');
    assert.equal(await phone.isHidden('#centre'), true, 'one surface at a time');
    await phone.click('.phonebar [data-surface="changes"]');
    await phone.locator('#right #review-changes', { hasText: 'greet.py' }).waitFor({ timeout: WAIT_MS });
    await phone.click('.phonebar [data-surface="chat"]');
    assert.equal(await phone.isVisible('#composer'), true);
    await phone.click('#phone-agents');
    await phone.waitForSelector('#sheet-agents[open]', { timeout: WAIT_MS });
    assert.equal(await phone.evaluate(() => (globalThis as unknown as InPage).document.activeElement?.getAttribute('data-key')), 'main', 'the sheet opens on the agent shown');
    await phone.click('#sheet-agents [role="treeitem"][data-key="main.1"] > .fwa-tree-row');
    await phone.waitForSelector('#sheet-agents:not([open])', { state: 'attached', timeout: WAIT_MS });
    await phone.locator('#chat-heading', { hasText: /^main\.1$/ }).waitFor({ timeout: WAIT_MS });
    assert.equal(await activeId(phone), 'phone-agents', 'the focus goes back to the button that opened the sheet');
    assert.equal(await nameOf(phone, '#phone-agents'), 'Agent: main.1');
    await phone.click('.phonebar [data-surface="more"]');
    await phone.waitForSelector('#sheet-more[open]', { timeout: WAIT_MS });
    await phone.click('#sheet-more button:has-text("Usage")');
    await phone.locator('.usage-popover').waitFor({ state: 'visible', timeout: WAIT_MS });
    await phone.close();
  } finally {
    await browser.close();
    await served.close();
  }
});

// --- a running delegated agent: a message from its chat, a stop and a rewind confirmed in their dialogs (32.3) ---

/** The composer's text and the focused control's, as the page holds them. */
interface InPageComposer {
  readonly document: { querySelector(selector: string): { readonly value: string } | null; readonly activeElement: { readonly textContent: string | null } | null };
}

async function focusedText(page: Page): Promise<string> {
  return page.evaluate(() => ((globalThis as unknown as InPageComposer).document.activeElement?.textContent ?? '').trim());
}

test('32.3: a message from a delegated agent\'s chat reaches it while it runs, Stop confirmed in its dialog ends it at once, and a rewind confirmed in its dialog undoes the turn', async () => {
  const scripted = scriptedProviderByAgent('anthropic', {
    main: [
      reply(call('m1', 'write_file', { path: 'a.txt', content: 'first\n' })),
      reply(call('m2', 'spawn', { ...BRIEF, objective: 'Write child.txt.', boundaries: { kind: 'WriteScope', paths: ['/workspace'] } })),
      reply(call('m3', 'wait', { children: ['main.1'] })),
      reply(say('Done.')),
      reply(call('m4', 'write_file', { path: 'a.txt', content: 'second\n' })),
      reply(say('Two.')),
    ],
    'main.1': [reply(call('s1', 'write_file', { path: 'child.txt', content: 'from the child\n' })), reply(call('s2', 'write_file', { path: 'more.txt', content: 'more\n' })), reply(say('Written.'))],
  });
  // The child's first two steps wait for the test: it is running while the page acts on it.
  const held = heldProvider(scripted.provider, 'main.1', 2);
  const served = await serve('web-running-child', held.provider, undefined, exampleConfig({ ...DEFAULT_EXAMPLE, memory: 'NoMemory', turnSnapshots: { kind: 'EachTurn' } }));
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const problems: string[] = [];
    page.on('pageerror', (error) => problems.push(`page error: ${error.message}`));
    await page.goto(`${served.base}/#token=${TOKEN}`);
    await page.waitForSelector('#app:not([hidden])', { timeout: WAIT_MS });
    const sent = async (text: string): Promise<void> => {
      await page.fill('#input', text);
      await page.keyboard.press('Enter');
      // The composer is emptied once the server has taken the message.
      await page.waitForFunction(() => (globalThis as unknown as InPageComposer).document.querySelector('#input')?.value === '', undefined, { timeout: WAIT_MS });
    };
    await sent('Delegate it.');
    await held.steps[0]?.reached;

    // The child's chat: what is written there goes to the child, in its next step.
    await page.click(agentRow('main.1'));
    await page.locator('#chat-heading', { hasText: /^main\.1$/ }).waitFor({ timeout: WAIT_MS });
    await sent('Also write more.txt.');
    // A template is a command for main: typed here, it is refused and kept, and nothing is sent.
    await page.fill('#input', '/fix child.txt');
    await page.keyboard.press('Enter');
    await page.locator('#attach-problem', { hasText: 'Commands go to main only' }).waitFor({ timeout: WAIT_MS });
    assert.equal(await page.inputValue('#input'), '/fix child.txt');
    await page.fill('#input', '');
    held.steps[0]?.release();
    const next = await held.steps[1]?.reached;
    assert.ok(JSON.stringify(next?.items).includes('Also write more.txt.'), 'the message is in the child\'s next request');

    // Stop, asked about in a dialog that opens on the choice that changes nothing; confirmed, it ends the step the child waits on.
    const stop = page.locator(`${agentRow('main.1')} .fwa-tree-action`);
    await page.hover(agentRow('main.1'));
    assert.equal(await stop.evaluate((element) => element.ownerDocument.getElementById(element.getAttribute('aria-labelledby') ?? '')?.textContent ?? ''), 'Stop main.1');
    await stop.click();
    const dialog = page.locator('dialog[open]');
    await dialog.waitFor({ timeout: WAIT_MS });
    assert.equal(await dialog.locator('h2').textContent(), 'Stop main.1?');
    assert.equal(await focusedText(page), 'Keep running', 'the dialog opens on the choice that changes nothing');
    await dialog.getByRole('button', { name: 'Stop', exact: true }).click();
    await dialog.waitFor({ state: 'detached', timeout: WAIT_MS });
    await page.locator(`${agentRow('main.1')} .fwa-tree-action`).waitFor({ state: 'detached', timeout: WAIT_MS });
    assert.deepEqual((await settled(served.opened, 120_000)).phase, { kind: 'Stopped', reason: { kind: 'Completed' } });
    assert.equal(scripted.requestsOf('main.1').length, 1, 'the stopped step was not answered');
    assert.equal(served.opened.session.stateOf('main.1' as never).phase.kind, 'Stopped');

    // A second turn on main, then a rewind to it, confirmed in its dialog: the file is as the first turn left it.
    await page.click(agentRow('main'));
    await page.locator('#chat-heading', { hasText: /^main$/ }).waitFor({ timeout: WAIT_MS });
    await sent('Second.');
    await page.locator('#items .msg-agent', { hasText: 'Two.' }).waitFor({ timeout: WAIT_MS });
    await settled(served.opened, 120_000);
    const rewind = page.locator('#review-turns .fwa-row-actions button').filter({ hasText: /^Rewind to turn 2…$/ });
    await rewind.click();
    await dialog.waitFor({ timeout: WAIT_MS });
    assert.equal(await dialog.locator('h2').textContent(), 'Rewind to turn 2?');
    assert.equal(await dialog.locator('p').textContent(), 'Undoes turn 2.');
    await dialog.getByRole('button', { name: 'Rewind', exact: true }).click();
    await page.locator('#review-turns li[data-turn="2"].turn-undone').waitFor({ timeout: WAIT_MS });
    const after = await fetch(`${served.base}/v3/conversations/main/file?path=${encodeURIComponent('/workspace/a.txt')}&offset=0&length=100`, { headers: { authorization: `Bearer ${TOKEN}` } });
    const piece = parseJson(client.filePiece, await after.text());
    assert.ok(piece.ok);
    assert.equal(new TextDecoder().decode(piece.value.bytes), 'first\n');
    assert.deepEqual(problems, []);
    await page.close();
  } finally {
    held.steps.forEach((step) => step.release());
    await browser.close();
    await served.close();
  }
});

test('30.2, 21.4: a template typed in the composer sends what it expands to, an unknown one is refused with the list and kept to correct, and a `//` line is sent with one `/` removed', async () => {
  const scripted = scriptedProvider('anthropic', [
    // The template is written in the session: templates are read from main's current layer.
    reply(call('w1', 'write_file', { path: 'fix.md', content: ['---', 'description: Fix a failing test.', 'argument-hint: <test> [why]', '---', 'Make $1 pass. The reason it fails: $2.', ''].join('\n') })),
    reply(say('Written.')),
    reply(say('Fixed.')),
    reply(say('Read.')),
  ]);
  const served = await serve('web-templates', scripted.provider, undefined, exampleConfig({ ...DEFAULT_EXAMPLE, promptTemplates: { kind: 'Directory', path: '/workspace' } }));
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const problems: string[] = [];
    page.on('pageerror', (error) => problems.push(`page error: ${error.message}`));
    await page.goto(`${served.base}/#token=${TOKEN}`);
    await page.waitForSelector('#app:not([hidden])', { timeout: WAIT_MS });
    const type = async (text: string): Promise<void> => {
      await page.fill('#input', text);
      await page.keyboard.press('Enter');
    };
    await type('Write the template.');
    await page.locator('#items .msg-agent', { hasText: 'Written.' }).waitFor({ timeout: WAIT_MS });
    await settled(served.opened, 120_000);

    await type('/deploy now');
    await page.locator('#status-text', { hasText: 'Not sent: there is no command /deploy. The commands, from /workspace:' }).waitFor({ timeout: WAIT_MS });
    assert.match((await page.textContent('#status-text')) ?? '', /\/fix <test> \[why\] {2}Fix a failing test\./);
    assert.equal(await page.inputValue('#input'), '/deploy now', 'the line is kept to correct');
    assert.equal(scripted.requests.length, 2, 'nothing refused was sent');

    await type('/fix a.test.ts "the clock is mocked"');
    await page.locator('#items .msg-user', { hasText: 'Make a.test.ts pass. The reason it fails: the clock is mocked.' }).waitFor({ timeout: WAIT_MS });
    await page.locator('#items .msg-agent', { hasText: 'Fixed.' }).waitFor({ timeout: WAIT_MS });
    await settled(served.opened, 120_000);
    await type('//etc/hosts is read-only');
    await page.locator('#items .msg-agent', { hasText: 'Read.' }).waitFor({ timeout: WAIT_MS });
    const users = scripted.requests.map((request) => request.items.flatMap((item) => (item.kind === 'User' ? [item.text] : [])).at(-1));
    assert.deepEqual(users.slice(2), ['Make a.test.ts pass. The reason it fails: the clock is mocked.', '/etc/hosts is read-only']);
    assert.deepEqual(problems, []);
    await page.close();
  } finally {
    await browser.close();
    await served.close();
  }
});

// --- images attached in the composer (PJ3) -------------------------------------------------------------

/** A PNG of one pixel: a real image, so that its thumbnail is drawn. */
const DOT = Uint8Array.from(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
/** A JPEG's signature and a few bytes: what the session takes as a JPEG. */
const JPEG = Uint8Array.of(0xff, 0xd8, 0xff, 0xe0, 4, 5, 6);

interface InPagePaste {
  readonly document: { querySelector(selector: string): { dispatchEvent(event: unknown): boolean } | null };
  readonly DataTransfer: new () => { readonly items: { add(file: unknown): void } };
  readonly File: new (parts: readonly unknown[], name: string, options: { readonly type: string }) => unknown;
  readonly ClipboardEvent: new (type: string, init: { readonly bubbles: boolean; readonly cancelable: boolean }) => object;
}

test('PJ3, 21.4: the web client attaches images by the file picker and by paste, refuses what the limits do not take, and sends the rest with the message to the session', async () => {
  const scripted = scriptedProvider('anthropic', [reply(say('One dot.'))]);
  // The adapter's part: it asks the session for the bytes of each image a request names.
  const fetched: Uint8Array[] = [];
  const provider: ModelProvider = {
    name: scripted.provider.name,
    call: (request, context) => {
      for (const item of request.items) if (item.kind === 'User') for (const image of item.images) fetched.push(context.image(image));
      return scripted.provider.call(request, context);
    },
  };
  const served = await serve('web-client-images', provider);
  const browser = await engine.launch();
  try {
    const page = await browser.newPage();
    const problems: string[] = [];
    page.on('console', (entry) => {
      if (entry.type() === 'error' || entry.type() === 'warning') problems.push(`${entry.type()}: ${entry.text()}`);
    });
    page.on('pageerror', (error) => problems.push(`page error: ${error.message}`));
    await page.goto(`${served.base}/#token=${TOKEN}`);
    await page.waitForSelector('#app:not([hidden])', { timeout: WAIT_MS });
    assert.equal(await page.getAttribute('#attach-input', 'accept'), 'image/png,image/jpeg,image/gif,image/webp');
    assert.equal(await nameOf(page, '#attach'), 'Attach images · up to 8, 5 MB each', 'the limits are in the button\'s name, not a paragraph');

    // A file that is not an image is refused by name, and the reason is shown beside the control and read out.
    await page.setInputFiles('#attach-input', [{ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('not a picture') }]);
    await page.locator('#attach-problem', { hasText: /^notes\.txt: / }).waitFor({ timeout: WAIT_MS });
    assert.equal(await page.getAttribute('#attach-problem', 'role'), 'status');
    assert.equal(await page.isHidden('#attachments'), true);

    // One by the file picker, one pasted into the message.
    await page.setInputFiles('#attach-input', [{ name: 'dot.png', mimeType: 'image/png', buffer: Buffer.from(DOT) }]);
    await page.locator('#attachments .attachment', { hasText: `dot.png, PNG, ${DOT.length} B` }).waitFor({ timeout: WAIT_MS });
    assert.equal(await page.textContent('#attach-problem'), '', 'an image taken clears the refusal before it');
    await page.evaluate((bytes) => {
      const window = globalThis as unknown as InPagePaste;
      const data = new window.DataTransfer();
      data.items.add(new window.File([Uint8Array.from(bytes)], 'pasted.jpg', { type: 'image/jpeg' }));
      // Firefox's constructor copies only the text of the data it is given; a paste's data is set on the event itself.
      const event = new window.ClipboardEvent('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'clipboardData', { value: data });
      window.document.querySelector('#input')?.dispatchEvent(event);
    }, [...JPEG]);
    await page.locator('#attachments .attachment', { hasText: `pasted.jpg, JPEG, ${JPEG.length} B` }).waitFor({ timeout: WAIT_MS });
    // The thumbnail is drawn from the image's own bytes, under the page's policy.
    assert.equal(await page.$eval('#attachments .attachment:first-child img', (image) => (image as unknown as { naturalWidth: number }).naturalWidth), 1);

    // Removed before sending: the focus goes to the remove button that takes its place.
    await page.click('#attachments button[data-attachment="2"]');
    assert.equal(await page.locator('#attachments .attachment').count(), 1);
    assert.equal(await page.evaluate(() => (globalThis as unknown as { document: { activeElement: { textContent: string | null } | null } }).document.activeElement?.textContent), 'Remove dot.png', 'an icon button, named by its tooltip');

    await page.fill('#input', 'What is in this picture?');
    await page.click('#send');
    await page.locator('#items .msg-user', { hasText: '1 image' }).waitFor({ timeout: WAIT_MS });
    await page.locator('#items .msg-agent', { hasText: 'One dot.' }).waitFor({ timeout: WAIT_MS });
    assert.equal(await page.isHidden('#attachments'), true, 'what was sent is no longer waiting');
    await settled(served.opened);

    // The session logged the image by hash, and the request to the model carried its bytes as they were chosen.
    const dot: ImageRef = { mediaType: 'image/png', hash: hashBytes(DOT), size: DOT.length };
    const user = served.opened.session.readConversation(MAIN_AGENT, 0, Number.MAX_SAFE_INTEGER).find((entry) => entry.event.kind === 'user_message');
    assert.deepEqual(user?.kind === 'Agent' && user.event.kind === 'user_message' ? user.event.images : undefined, [dot]);
    assert.deepEqual(scripted.requests[0]?.items[0], { kind: 'User', text: 'What is in this picture?', images: [dot] });
    assert.deepEqual(fetched, [DOT]);
    assert.deepEqual(problems, []);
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
const STATUS = '#status-text';
const FILE_META = '.centre-panel:not([hidden]) .view-meta';

test('21.4, A4: the web client says what failed and recovers: an unreachable server, a refused token, a tree that cannot be read, a file read while the tree is read afresh, a graph that stopped, an abort while connecting, events out of order (third review, B1 to B3, B5, B6, G2)', async () => {
  const scripted = scriptedProvider('anthropic', [reply(call('c1', 'shell', { command: 'mkdir -p src && printf "alpha\\n" > src/a.txt' })), reply(say('Done.'))]);
  const served = await serve('web-client-failures', scripted.provider);
  const browser = await engine.launch();
  try {
    const sent = await fetch(`${served.base}/v3/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: client.sendRequest.encode({ text: 'Make a file.', images: [], priority: 'Next', trace: none }),
    });
    assert.equal(sent.status, 204);
    await settled(served.opened);
    const info = served.service.info();

    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const wire = new Wire();
    await page.routeWebSocket(/\/v3\/channel$/, (socket) => wire.connect(socket));

    // G2: the server cannot be reached at first. The page says when it tries again, with the token it holds, asking for nothing.
    wire.plan.push('Unreachable');
    await page.goto(`${served.base}/#token=${TOKEN}`);
    await page.locator('#gate-problem', { hasText: 'Reconnecting in' }).waitFor({ timeout: WAIT_MS });
    await page.waitForSelector('#app:not([hidden])', { timeout: WAIT_MS });
    assert.equal(await page.inputValue('#gate-token'), '', 'the token was not asked for again');

    // B3: the root of the tree cannot be read. The side bar says why, in place of "Loading…"; Refresh reads it again.
    wire.answer = (call) => (call.kind === 'Files' && call['path'] === '/' ? { kind: 'Refused', id: call.id ?? 0, error: { kind: 'BadRequest', detail: 'the test refused this listing' } } : undefined);
    await page.keyboard.press('Alt+2');
    await page.locator('#left', { hasText: "Couldn't read files: the test refused this listing" }).waitFor({ timeout: WAIT_MS });
    assert.doesNotMatch(await text(page, '#left'), /Loading/);
    wire.answer = () => undefined;
    await page.click('#files-refresh');
    await page.click(fileRow('/workspace/src'));
    await page.waitForSelector(fileRow('/workspace/src/a.txt'), { timeout: WAIT_MS });

    // B2: a file is being read when the tree is read afresh. The file's tab is not left "Loading…", and the file is read once.
    const heldFiles: Message[] = [];
    wire.rewrite = (reply) => {
      if (reply.kind === 'Answer' && (reply['answer'] as Message).kind === 'File') {
        heldFiles.push(reply);
        return [];
      }
      return [reply];
    };
    await page.click(fileRow('/workspace/src/a.txt'));
    await until('the first read of the file', () => heldFiles.length === 1);
    assert.equal(await text(page, FILE_META), 'Loading…');
    await page.click('#files-refresh');
    await page.waitForSelector(fileRow('/workspace/src/a.txt'), { timeout: WAIT_MS });
    wire.rewrite = (reply) => [reply];
    for (const held of heldFiles) wire.last().page.send(JSON.stringify(held));
    await page.waitForFunction(() => (globalThis as unknown as InPage).document.querySelector('.centre-panel:not([hidden]) .file-content')?.textContent === 'alpha\n', undefined, { timeout: WAIT_MS });
    assert.equal(await text(page, FILE_META), '6 bytes');
    assert.equal(heldFiles.length, 1);
    await page.click('#tab-chat');
    await page.keyboard.press('Alt+1');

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
    await page.locator(STATUS, { hasText: 'Graph updates stopped: the test refused the graph' }).waitFor({ timeout: WAIT_MS });
    await page.waitForTimeout(500);
    assert.match(await text(page, STATUS), /Graph updates stopped: the test refused the graph/, 'the conversation catching up did not wipe it');
    wire.answer = () => undefined;

    // B1: another conversation is opened while the connection is being opened again. The one left is never followed.
    wire.holdWelcome = true;
    const dropped = wire.connections.length;
    wire.drop();
    await until('a new connection', () => wire.connections.length > dropped && wire.last().calls.some((sent) => sent.kind === 'Hello'));
    const opening = wire.last();
    await page.click('#open-session-log');
    wire.releaseWelcomes();
    await until('the directory to be followed', () => opening.calls.some((sent) => sent.kind === 'Follow' && sent['conversation'] === info.directory));
    await page.waitForTimeout(500);
    assert.equal(mainFollow(opening), undefined, 'the conversation left while connecting was not followed');
    assert.equal(await page.textContent('#chat-heading'), 'Session log');

    // G2: the server refuses the token in the middle of the session. The page asks for it again, says why, and goes on once given it.
    wire.plan.push('Unauthorized');
    wire.drop();
    await page.locator('#gate-problem', { hasText: 'Wrong token (the test refused the token)' }).waitFor({ timeout: WAIT_MS });
    assert.equal(await page.isHidden('#app'), true);
    assert.equal(await page.evaluate(() => (globalThis as unknown as { sessionStorage: { getItem(key: string): string | null } }).sessionStorage.getItem('fwa.token')), null, 'the refused token is forgotten');
    // The logs cannot be read as the page is let in again: the errors item says so, in place of a count gone stale.
    wire.answer = (call) => (call.kind === 'Signals' ? { kind: 'Refused', id: call.id ?? 0, error: { kind: 'BadRequest', detail: 'the test refused the logs' } } : undefined);
    await page.fill('#gate-token', TOKEN);
    await page.click('#gate-form button[type="submit"]');
    await page.waitForSelector('#app:not([hidden])', { timeout: WAIT_MS });
    await page.locator('#status-errors:not([hidden])', { hasText: "Couldn't read logs: the test refused the logs" }).waitFor({ timeout: WAIT_MS });
    wire.answer = () => undefined;
    // The graph, which had stopped, is followed again: its refusal is no longer said, and the tree lists the agents.
    await page.waitForFunction((status) => !((globalThis as unknown as InPage).document.querySelector(status)?.textContent ?? '').includes('Graph'), STATUS, { timeout: WAIT_MS });
    await page.waitForSelector(agentRow(info.main), { timeout: WAIT_MS });

    // B6: an event comes twice. The view stops and says so rather than show the conversation wrongly; choosing it again reads it afresh.
    let doubled = false;
    wire.rewrite = (reply) => {
      const frame = reply['frame'] as Message | undefined;
      if (reply.kind !== 'Frame' || frame?.kind !== 'Event' || frame['conversation'] !== info.main || doubled) return [reply];
      doubled = true;
      return [reply, reply];
    };
    await page.click(agentRow(info.main));
    await page.locator(STATUS, { hasText: 'expected event 1, was given event 0' }).waitFor({ timeout: WAIT_MS });
    wire.rewrite = (reply) => [reply];
    await page.click(agentRow(info.main));
    await page.locator('#items .msg-agent', { hasText: 'Done.' }).waitFor({ timeout: WAIT_MS });
    // The items can be drawn before the status's "Loading…" is cleared; the view must reach no status, not pass through it.
    await page.waitForFunction((status) => ((globalThis as unknown as InPage).document.querySelector(status)?.textContent ?? '') === '', STATUS, { timeout: WAIT_MS });
    assert.equal(await page.textContent(STATUS), '');

    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await served.close();
  }
});

/** The agent's reply in the test below: Markdown with a link, a link that must not be one, markup and an entity. */
const PROSE = [
  'Here is the plan.',
  '',
  '## What changed',
  '',
  '- **lib/greet.py** now says _hello_',
  '- See [the docs](https://example.com/docs) and [this](javascript:alert(1))',
  '',
  'A tag stays text: <script>alert(1)</script> &amp; that is all.',
  '',
  '```sh',
  'python3 lib/greet.py',
  '```',
].join('\n');

test('32.4, UI3: an empty conversation says so; the agent\'s Markdown is drawn as prose, with only http links and no markup read; a failed turn says why, and Retry fills the composer without sending', async () => {
  // One reply only: the second message finds the script at its end, and the provider fails it.
  const scripted = scriptedProvider('anthropic', [reply(say(PROSE))]);
  const served = await serve('web-prose', scripted.provider);
  const browser = await engine.launch();
  try {
    const page = await browser.newPage();
    const problems: string[] = [];
    page.on('console', (entry) => {
      if (entry.type() === 'error' || entry.type() === 'warning') problems.push(`${entry.type()}: ${entry.text()}`);
    });
    page.on('pageerror', (error) => problems.push(`page error: ${error.message}`));
    await page.goto(`${served.base}/#token=${TOKEN}`);
    await page.waitForSelector('#app:not([hidden])', { timeout: WAIT_MS });

    // The empty state says what will be here and what to do; the client offers no message of its own to send.
    await page.waitForSelector('#empty:not([hidden])', { timeout: WAIT_MS });
    assert.match(await text(page, '#empty'), /^No messages yet\s*Describe a task to start\.$/);
    assert.equal(await page.$('#suggestion'), null);

    await page.fill('#input', 'Fix the greeting.');
    await page.keyboard.press('Enter');
    const answer = page.locator('#items .msg-agent', { hasText: 'Here is the plan.' });
    await answer.waitFor({ timeout: WAIT_MS });
    await settled(served.opened);
    assert.equal(await page.isHidden('#empty'), true, 'the empty state goes with the first message');

    // Headings, lists, emphasis and code are elements; the heading sits below the message's own.
    assert.equal(await answer.locator('h4').textContent(), 'What changed');
    assert.equal(await answer.locator('li strong').textContent(), 'lib/greet.py');
    assert.equal(await answer.locator('li em').textContent(), 'hello');
    assert.match((await answer.locator('pre').textContent()) ?? '', /python3 lib\/greet\.py/);
    // The http link is one, opened apart and showing its address; the javascript: one is only its words.
    const links = await answer.locator('a').evaluateAll((anchors) => anchors.map((anchor) => ({ href: anchor.getAttribute('href'), rel: anchor.getAttribute('rel'), title: anchor.getAttribute('title'), text: anchor.textContent })));
    assert.deepEqual(links, [{ href: 'https://example.com/docs', rel: 'noopener noreferrer', title: 'https://example.com/docs', text: 'the docs' }]);
    assert.match((await answer.textContent()) ?? '', /See the docs and this(?!\))/);
    assert.doesNotMatch((await answer.textContent()) ?? '', /javascript/);
    // Markup and entities in the text are the characters they are.
    assert.equal(await page.$('#items script, #items img'), null, 'nothing the agent wrote is read as markup');
    assert.match((await answer.textContent()) ?? '', /A tag stays text: <script>alert\(1\)<\/script> &amp; that is all\./);

    // The second message has no reply in the script: the provider fails the turn.
    await page.fill('#input', 'And now the tests.');
    await page.keyboard.press('Enter');
    const failed = page.locator('#items .fwa-notice--error', { hasText: 'Provider error (HTTP 500)' });
    await failed.waitFor({ timeout: WAIT_MS });
    await failed.locator('summary', { hasText: 'Details' }).click();
    assert.match((await failed.textContent()) ?? '', /the script has no reply number 2/);
    await page.locator('#items .stopped', { hasText: 'Stopped: provider error' }).waitFor({ timeout: WAIT_MS });
    await settled(served.opened);

    // Retry puts the message back in the composer, with the focus, and sends nothing until the reader does.
    const requests = scripted.requests.length;
    await failed.locator('button', { hasText: 'Retry' }).click();
    assert.equal(await page.inputValue('#input'), 'And now the tests.');
    assert.equal(await activeId(page), 'input');
    await page.waitForTimeout(500);
    assert.equal(await page.locator('#items .msg-user').count(), 2, 'no message was sent');
    assert.equal(scripted.requests.length, requests);
    assert.deepEqual(problems, []);
  } finally {
    await browser.close();
    await served.close();
  }
});
