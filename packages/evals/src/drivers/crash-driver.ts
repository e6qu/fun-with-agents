// Runs a scripted session in its own process and kills that process, with
// SIGKILL, at a chosen event. Killing is the only way a test stops a component
// (design 13): there is no clean shutdown to exercise.
//
// usage: node crash-driver.ts <directory> <config file> <script file> <prompt> <die-at> [fetching-model]
// `die-at` names an event of the main agent as `kind`, or `kind:index` for a
// call made from code; or an event of a workflow as `workflow:kind:node`.
// The script file holds a list of replies, for a session with one agent, or an
// object of such lists by agent id. With `fetching-model`, the model instead
// sends the request the Anthropic adapter sends, through the egress proxy, to
// a network that answers nothing: for a test that dies before a model request
// is sent. (The adapter itself reads environment variables that the Deno
// launcher's permissions do not grant.)

import { readFileSync } from 'node:fs';
import process from 'node:process';
import { openNodeSession, silentTelemetry } from '@fwa/host-node';
import { hostUnderTest } from '@fwa/host-node/testing';
import { err, none } from '@fwa/core';
import { MAIN_AGENT } from '@fwa/runtime';
import type { ModelProvider } from '@fwa/runtime';
import { scriptedProvider, scriptedProviderByAgent } from '../scripted/scripted.ts';
import type { ScriptedReply } from '../scripted/scripted.ts';

const [directory, configFile, scriptFile, prompt, dieAt, model] = process.argv.slice(2);

const fetchingModel: ModelProvider = {
  name: 'anthropic',
  call: async (_request, context) => {
    let detail = 'this model answers nothing';
    try {
      await context.fetch('https://api.anthropic.com/v1/messages', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', signal: context.signal });
    } catch (cause) {
      detail = cause instanceof Error ? cause.message : detail;
    }
    return err({ kind: 'ProviderError', status: 0, detail, retried: 0 });
  },
};

if (directory === undefined || configFile === undefined || scriptFile === undefined || prompt === undefined || dieAt === undefined) {
  throw new Error('usage: crash-driver <directory> <config file> <script file> <prompt> <die-at>');
}

function isScript(value: unknown): value is ScriptedReply[] {
  return Array.isArray(value);
}
function isScriptsByAgent(value: unknown): value is { readonly [agent: string]: ScriptedReply[] } {
  return typeof value === 'object' && value !== null && Object.values(value).every(isScript);
}
const script: unknown = JSON.parse(readFileSync(scriptFile, 'utf8'));
if (!isScript(script) && !isScriptsByAgent(script)) throw new Error('the script file holds neither a list of replies nor lists of replies by agent');
const provider =
  model === 'fetching-model' ? fetchingModel : isScript(script) ? scriptedProvider('anthropic', script).provider : scriptedProviderByAgent('anthropic', script).provider;

function reached(label: string): void {
  process.stdout.write(`${label}\n`);
  // The event is committed. Die here, before any of its effects is performed.
  if (label === dieAt) process.kill(process.pid, 'SIGKILL');
}

const opened = await openNodeSession({
  host: hostUnderTest(),
  directory,
  session: 'test',
  configText: readFileSync(configFile, 'utf8'),
  environment: {},
  fetch: async () => {
    throw new Error('offline');
  },
  providers: [provider],
  evaluation: none,
  telemetry: silentTelemetry,
  diagnostics: (text) => process.stderr.write(text),
  notify: (notice) => {
    if (notice.kind === 'WorkflowEvent') {
      reached(`workflow:${notice.event.kind}${'node' in notice.event ? `:${notice.event.node}` : ''}`);
      return;
    }
    if (notice.kind !== 'Event' || notice.actor !== MAIN_AGENT) return;
    const event = notice.event;
    const index = 'ref' in event && event.ref.kind === 'Code' ? `:${event.ref.index}` : '';
    reached(`${event.kind}${index}`);
  },
});
opened.session.send(prompt, 'Next');
