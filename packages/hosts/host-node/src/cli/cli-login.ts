// `fwa login chatgpt` and `fwa logout chatgpt` (24.4): sign in with ChatGPT,
// so that the OpenAI models are paid for by the person's ChatGPT plan, and
// keep the sign-in in a file of the host's for the egress proxy to renew.
//
// The person runs this, at a terminal, on the machine that runs the proxy: it
// opens no session and no agent sees it. It prints the address to open, and
// waits for the browser's return on a loopback listener; when the browser is
// on another machine, the person pastes the address it was sent to instead.

import { createServer } from 'node:http';
import type { Server } from 'node:http';
import process from 'node:process';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { none, some } from '@fwa/core';
import type { Option, Result } from '@fwa/core';
import {
  CALLBACK_PORT,
  CHATGPT_DISCOVERY_URL,
  CHATGPT_TOKEN_ENDPOINT,
  authorizationUrl,
  codeExchangeForm,
  identityOf,
  missingPlanScopes,
  newAttempt,
  newHostId,
  parseCallback,
  parseTokenAnswer,
  redirectUri,
  revocationEndpoint,
} from '../sign-in/chatgpt-protocol.ts';
import type { Callback, SignInAttempt } from '../sign-in/chatgpt-protocol.ts';
import { readSignIn, removeSignIn, writeSignIn } from '../sign-in/sign-in-store.ts';
import type { SignInRecord } from '../sign-in/sign-in-store.ts';
import { LOGIN_USAGE } from './usage.ts';

/** How long the sign-in waits for the browser. */
const WAIT_MS = 600_000;

/** What the consent page shows a first sign-in as. */
const APPLICATION_NAME = 'fun-with-agents';

function page(message: string): string {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>fwa sign-in</title></head><body><p>${message}</p></body></html>`;
}

/**
 * The callback, from whichever comes first: the browser at the loopback
 * listener, or a line the person pastes. A request that is not this
 * sign-in's callback is answered and ignored.
 */
function awaitCallback(port: number, attempt: SignInAttempt, redirect: string, clientId: Option<string>, url: string): Promise<Result<Callback, string>> {
  return new Promise((resolve) => {
    let server: Server | undefined;
    // Publishing the address is a readiness signal to both browsers and
    // automated clients. A failed bind still permits a pasted callback.
    const announce = (listening: boolean): void => {
      if (settled) return;
      const how = listening
        ? `Waiting for the browser on ${redirect}. If it runs on another machine, paste here the address it ends at.`
        : 'Paste here the address the browser ends at.';
      process.stdout.write(`Open this address in a browser, sign in to ChatGPT and allow ${APPLICATION_NAME} to use your plan:\n\n  ${url}\n\n${how}\n`);
    };
    const lines = createInterface({ input: process.stdin, terminal: false });
    const timer = setTimeout(() => {
      done({ ok: false, error: `no answer from the browser within ${String(WAIT_MS / 60_000)} minutes` });
    }, WAIT_MS);
    let settled = false;
    const done = (result: Result<Callback, string>): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      lines.close();
      server?.close();
      server?.closeAllConnections();
      resolve(result);
    };
    lines.on('line', (line) => {
      if (line.trim() === '') return;
      const parsed = parseCallback(line, attempt, redirect, clientId);
      if (parsed.ok) done(parsed);
      else process.stderr.write(`${parsed.error}\n`);
    });
    server = createServer((request, response) => {
      const parsed = parseCallback(`http://${request.headers.host ?? ''}${request.url ?? ''}`, attempt, redirect, clientId);
      response.setHeader('Content-Type', 'text/html; charset=utf-8');
      response.setHeader('Cache-Control', 'no-store');
      response.setHeader('Connection', 'close');
      if (!parsed.ok) {
        response.statusCode = 400;
        response.end(page('This is not the sign-in fwa is waiting for. Start it again from the terminal.'));
        return;
      }
      response.statusCode = 200;
      // Let the browser receive its page before closing the connections.
      response.once('close', () => done(parsed));
      response.end(page(parsed.value.kind === 'Code' ? 'Signed in. You can close this tab and return to the terminal.' : 'Sign-in cancelled. You can close this tab.'));
    });
    server.once('listening', () => announce(true));
    server.on('error', (cause) => {
      if (!server?.listening) announce(false);
      process.stderr.write(`could not listen on 127.0.0.1:${String(port)} (${cause.message}); paste the address the browser ends at instead\n`);
      server = undefined;
    });
    server.listen(port, '127.0.0.1');
  });
}

async function post(url: string, form: URLSearchParams): Promise<{ readonly status: number; readonly text: string }> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: form.toString(),
    redirect: 'error',
    signal: AbortSignal.timeout(60_000),
  });
  return { status: response.status, text: await response.text() };
}

async function login(file: string, port: number): Promise<number> {
  const earlier = readSignIn(file);
  // A file that is there but cannot be read is the person's to look at: it is not replaced.
  if (!earlier.ok && !earlier.error.startsWith('there is no sign-in')) throw new Error(earlier.error);
  const previous: Option<SignInRecord> = earlier.ok ? some(earlier.value) : none;
  const hostId = previous.kind === 'Some' ? previous.value.hostId : newHostId();
  const clientId: Option<string> = previous.kind === 'Some' ? some(previous.value.clientId) : none;
  const attempt = newAttempt();
  const redirect = redirectUri(port);
  const url = authorizationUrl({ attempt, hostId, clientId, redirectUri: redirect, applicationName: APPLICATION_NAME });
  const callback = await awaitCallback(port, attempt, redirect, clientId, url);
  if (!callback.ok) throw new Error(callback.error);
  if (callback.value.kind === 'Denied') {
    process.stderr.write('the sign-in was cancelled in the browser; nothing was kept\n');
    return 1;
  }
  const issued = callback.value.clientId;
  const answer = await post(CHATGPT_TOKEN_ENDPOINT, codeExchangeForm(callback.value, attempt, redirect));
  const tokens = parseTokenAnswer(answer.status, answer.text);
  if (!tokens.ok) throw new Error(tokens.error);
  const identity = identityOf(tokens.value.idToken, issued, attempt.nonce, Date.now());
  if (!identity.ok) throw new Error(identity.error);
  const missing = missingPlanScopes(tokens.value.scopes);
  if (missing.length > 0) {
    // Nothing is kept: a token without the plan's scopes would only be refused at every model call.
    throw new Error(`the account allowed signing in but not the use of its plan (${missing.join(' ')} not granted): turn on token sharing for it, then sign in again`);
  }
  writeSignIn(file, { version: 1, hostId, clientId: issued, subject: identity.value.subject, email: identity.value.email, refreshToken: tokens.value.refreshToken });
  const who = identity.value.email === '' ? identity.value.subject : identity.value.email;
  process.stdout.write(
    `\nSigned in as ${who}. The sign-in is kept in ${file}.\nClient ID: ${issued}\n\nIn the configuration (examples/config.chatgpt.json shows the whole of it):\n` +
      `  egress.credentials: {"kind": "ChatGptSignIn", "id": "chatgpt", "clientId": "${issued}", "signIn": "chatgpt-sign-in", "handOut": {"kind": "Never"}}\n` +
      `  secrets.signIns:    {"id": "chatgpt-sign-in", "file": "${file}"}\n` +
      '  and the binding for api.openai.com names "chatgpt" in place of an API key.\n',
  );
  return 0;
}

async function logout(file: string): Promise<number> {
  const record = readSignIn(file);
  if (!record.ok) throw new Error(record.error);
  // Revoked where OpenAI's discovery document says; the file goes either way, and the person is told which.
  let revoked = 'OpenAI names no revocation endpoint, so the sign-in was not revoked there; remove the application from your ChatGPT settings to end it';
  try {
    const discovery = await fetch(CHATGPT_DISCOVERY_URL, { redirect: 'error', signal: AbortSignal.timeout(30_000) });
    const endpoint = revocationEndpoint(await discovery.text());
    if (endpoint.kind === 'Some') {
      const answer = await post(endpoint.value, new URLSearchParams({ token: record.value.refreshToken, token_type_hint: 'refresh_token', client_id: record.value.clientId }));
      revoked = answer.status === 200 ? 'revoked at OpenAI' : `OpenAI answered ${String(answer.status)} to the revocation, so it may still be live there`;
    }
  } catch (cause) {
    revoked = `OpenAI could not be reached (${cause instanceof Error ? cause.message : String(cause)}), so the sign-in was not revoked there`;
  }
  removeSignIn(file);
  process.stdout.write(`Removed ${file}; ${revoked}.\n`);
  return 0;
}

export async function loginCommand(command: 'login' | 'logout', argv: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args: [...argv], options: { 'sign-in': { type: 'string' }, port: { type: 'string' } }, allowPositionals: true, strict: true });
  const file = values['sign-in'];
  if (positionals.length !== 1 || positionals[0] !== 'chatgpt' || file === undefined) throw new Error(LOGIN_USAGE);
  if (!file.startsWith('/')) throw new Error('--sign-in must be an absolute path');
  if (command === 'logout') {
    if (values.port !== undefined) throw new Error(LOGIN_USAGE);
    return logout(file);
  }
  const port = values.port === undefined ? CALLBACK_PORT : Number(values.port);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('--port must be a port from 1024 to 65535');
  return login(file, port);
}
