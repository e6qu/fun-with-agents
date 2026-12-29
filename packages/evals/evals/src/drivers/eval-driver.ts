// Runs one evaluation task in a fresh session, in a process of its own, and
// exits. It is the only part of an evaluation that is the agent's code: the
// harness starts it, waits for it, and reads the session it leaves behind.
// It grades nothing and is told nothing about how the task is graded (17.2).
//
// usage: <runtime> eval-driver.ts <request file>

import { existsSync, readFileSync } from 'node:fs';
import process from 'node:process';
import { WorkspacePath, err, none, ok, textPayload } from '@fwa/core';
import type { ProviderName } from '@fwa/core';
import { parseJson } from '@fwa/codec';
import { denoHost, nodeHost, openNodeSession, silentTelemetry } from '@fwa/host-node';
import { anthropicProvider } from '@fwa/provider-anthropic';
import { openaiProvider } from '@fwa/provider-openai';
import { MAIN_AGENT } from '@fwa/runtime';
import type { ModelProvider } from '@fwa/ports';
import { DRIVER_EXIT, RELAY_METHOD, RELAY_PLACEHOLDER, RELAY_TARGET, RELAY_TOKEN, driverRequest, scriptedAnswer, scriptedAsk } from './driver-request.ts';
import type { DriverProvider } from './driver-request.ts';
import { agentNamedIn, assistantMessage, positionOf } from '../scripted/scripted.ts';

const [requestFile] = process.argv.slice(2);
if (requestFile === undefined) throw new Error('usage: eval-driver <request file>');
const parsed = parseJson(driverRequest, readFileSync(requestFile, 'utf8'));
if (!parsed.ok) throw new Error(`the run request does not parse at ${parsed.error.path}: expected ${parsed.error.expected}, found ${parsed.error.found}`);
const request = parsed.value;
if (existsSync(request.directory)) throw new Error(`the session directory ${request.directory} already exists; every run is a fresh session`);

/**
 * The scripted model, which the harness plays: each call says where the
 * request stands in the script, and the harness answers with the reply and
 * what it used (17.2).
 */
function scripted(name: ProviderName, relay: string, token: string): ModelProvider {
  return {
    name,
    call: async (model, context) => {
      const position = positionOf(model);
      const ask = scriptedAsk.encode({ provider: name, model: model.model.model, purpose: model.purpose, agent: agentNamedIn(model.system) ?? '', turn: position.turn, compacted: position.compacted });
      const response = await fetch(relay, { method: 'POST', headers: { 'content-type': 'application/json', [RELAY_TOKEN]: token }, body: ask, signal: context.signal });
      const text = await response.text();
      if (!response.ok) return err({ kind: 'ProviderError', status: response.status, detail: text, retried: 0 });
      const answer = parseJson(scriptedAnswer, text);
      if (!answer.ok) throw new Error(`the scripted model's answer does not parse at ${answer.error.path}: expected ${answer.error.expected}`);
      if (answer.value.kind === 'NoReply') return err({ kind: 'ProviderError', status: 500, detail: answer.value.detail, retried: 0 });
      return ok(assistantMessage(answer.value.parts, answer.value.usage, context));
    },
  };
}

/** A transport that hands every request to the harness's relay, which decides whether it leaves and attaches the key. */
function relayFetch(relay: string, token: string): typeof fetch {
  return async (input, init) => {
    const original = new Request(input, init);
    const headers = new Headers(original.headers);
    headers.set(RELAY_TARGET, original.url);
    headers.set(RELAY_METHOD, original.method);
    headers.set(RELAY_TOKEN, token);
    const body = original.method === 'GET' || original.method === 'HEAD' ? undefined : new Uint8Array(await original.arrayBuffer());
    return fetch(relay, { method: 'POST', headers, ...(body === undefined ? {} : { body }), signal: original.signal, redirect: 'manual' });
  };
}

function providers(provider: DriverProvider): readonly ModelProvider[] {
  // The configuration names the vendor; the script stands in for whichever it is.
  if (provider.kind === 'Scripted') return [scripted('anthropic', provider.relay, provider.token), scripted('openai', provider.relay, provider.token)];
  return [anthropicProvider(), openaiProvider()];
}

let userMessages = 0;
let stops = 0;
const opened = await openNodeSession({
  host: request.host === 'node' ? nodeHost() : denoHost(),
  directory: request.directory,
  session: 'evaluation',
  configText: request.configText,
  environment: Object.fromEntries(request.provider.secretVariables.map((variable) => [variable, RELAY_PLACEHOLDER])),
  // A scripted run's relay answers a decision service's requests with its stand-in, and refuses every other.
  fetch: relayFetch(request.provider.relay, request.provider.token),
  providers: providers(request.provider),
  telemetry: silentTelemetry,
  // A session under evaluation proposes no change to the agent.
  evaluation: none,
  notify: (notice) => {
    if (notice.kind !== 'Event' || notice.actor !== MAIN_AGENT) return;
    if (notice.event.kind === 'user_message') userMessages += 1;
    // A stop counts for the turn only once that turn's message is in the log.
    if (notice.event.kind === 'stopped') stops = userMessages;
  },
});

async function run(): Promise<number> {
  const layer = opened.session.stateOf(MAIN_AGENT).layer;
  for (const file of request.files) {
    // The directories above the file, from the top down. One that is already there is left as it is.
    const segments = file.path.split('/').slice(1, -1);
    for (let depth = 1; depth <= segments.length; depth++) {
      const directory = WorkspacePath.parse(`/${segments.slice(0, depth).join('/')}`);
      if (!directory.ok) throw new Error(`starting file ${file.path}: bad directory`);
      const made = await opened.workspace.fs({ kind: 'MakeDirectory', layer, path: directory.value });
      if (made.kind === 'FsFailed' && made.error.kind !== 'AlreadyExists') throw new Error(`starting file ${file.path}: could not make ${directory.value}: ${made.error.kind}`);
    }
    const written = await opened.workspace.fs({ kind: 'Write', layer, path: file.path, content: textPayload(file.content), mode: 'CreateOrOverwrite', protected: [], guard: { kind: 'Unguarded' } });
    if (written.kind !== 'Written') throw new Error(`starting file ${file.path}: could not be written: ${written.kind === 'FsFailed' ? written.error.kind : written.kind}`);
  }

  for (const [index, prompt] of request.prompts.entries()) {
    opened.session.send(prompt, 'Next');
    const started = Date.now();
    while (stops < index + 1) {
      if (Date.now() - started > request.wallMsPerPrompt) {
        process.stderr.write(`prompt ${index + 1} did not finish within ${request.wallMsPerPrompt} ms\n`);
        return DRIVER_EXIT.timedOut;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  return DRIVER_EXIT.finished;
}

// The harness can copy the session as soon as this process exits. Wait
// for the realm even when installing a starting file or sending a prompt
// throws, so its SQLite sidecars cannot disappear mid-copy.
const code = await run().finally(() => opened.workspace.terminate());
process.exit(code);
