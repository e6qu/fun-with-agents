// Runs a scripted session in its own process and kills that process, with
// SIGKILL, at a chosen event. Killing is the only way a test stops a component
// (design 13): there is no clean shutdown to exercise.
//
// usage: node crash-driver.ts <directory> <config file> <script file> <prompt> <die-at> [fetching-model | decision-service=<file>]
// `die-at` names an event of the main agent as `kind`, `kind:index` for a
// call made from code, or `egress_hook:hook` for an egress hook's verdict; an
// event of a workflow as `workflow:kind:node`; or `decision_service_asked`,
// when a question has reached the decision service and before it answers.
// The script file holds a list of replies, for a session with one agent, or an
// object of such lists by agent id. With `fetching-model`, the model instead
// sends the request the Anthropic adapter sends, through the egress proxy, to
// a network that answers nothing: for a test that dies before a model request
// is sent. (The adapter itself reads environment variables that the Deno
// launcher's permissions do not grant.) With `decision-service=<file>`, the
// network is a stand-in decision service that answers every question "yes";
// the file holds its host, path and key, the probability it answers with,
// and the session's environment, which holds the key.

import { readFileSync } from 'node:fs';
import process from 'node:process';
import { openNodeSession, silentTelemetry } from '@fwa/host-node';
import { hostUnderTest } from '@fwa/host-node/testing';
import { err, none } from '@fwa/core';
import { MAIN_AGENT } from '@fwa/runtime';
import type { ModelProvider } from '@fwa/ports';
import { isScript, isScriptsByAgent, scriptedProvider, scriptedProviderByAgent } from '../scripted/scripted.ts';
import { fakeDecisionService } from '../fixtures/decision-service.ts';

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

const script: unknown = JSON.parse(readFileSync(scriptFile, 'utf8'));
if (!isScript(script) && !isScriptsByAgent(script)) throw new Error('the script file holds neither a list of replies nor lists of replies by agent');
const provider =
  model === 'fetching-model' ? fetchingModel : isScript(script) ? scriptedProvider('anthropic', script).provider : scriptedProviderByAgent('anthropic', script).provider;

function reached(label: string): void {
  process.stdout.write(`${label}\n`);
  // The event is committed. Die here, before any of its effects is performed.
  if (label === dieAt) process.kill(process.pid, 'SIGKILL');
}

interface DecisionServiceFile {
  readonly host: string;
  readonly path: string;
  readonly key: string;
  readonly probability: number;
  readonly environment: { readonly [name: string]: string };
}

function isDecisionServiceFile(value: unknown): value is DecisionServiceFile {
  if (typeof value !== 'object' || value === null) return false;
  const { host, path, key, probability, environment } = value as { readonly [name: string]: unknown };
  return (
    typeof host === 'string' &&
    typeof path === 'string' &&
    typeof key === 'string' &&
    typeof probability === 'number' &&
    typeof environment === 'object' &&
    environment !== null &&
    Object.values(environment).every((entry) => typeof entry === 'string')
  );
}

const offline: typeof fetch = async () => {
  throw new Error('offline');
};

function decisionServiceFrom(mode: string | undefined): { readonly fetch: typeof fetch; readonly environment: { readonly [name: string]: string } } {
  if (mode === undefined || !mode.startsWith('decision-service=')) return { fetch: offline, environment: {} };
  const file: unknown = JSON.parse(readFileSync(mode.slice('decision-service='.length), 'utf8'));
  if (!isDecisionServiceFile(file)) throw new Error('the decision service file does not hold a host, path, key, probability and environment');
  const service = fakeDecisionService({
    host: file.host,
    path: file.path,
    token: file.key,
    answer: () => ({ kind: 'Yes', probability: file.probability }),
    // The question has reached the service, and nothing of its answer is in the log.
    applied: () => reached('decision_service_asked'),
  });
  return { fetch: service.fetch, environment: file.environment };
}

const network = decisionServiceFrom(model);

const opened = await openNodeSession({
  host: hostUnderTest(),
  directory,
  session: 'test',
  configText: readFileSync(configFile, 'utf8'),
  environment: { ...network.environment },
  fetch: network.fetch,
  providers: [provider],
  evaluation: none,
  telemetry: silentTelemetry,
  notify: (notice) => {
    if (notice.kind === 'WorkflowEvent') {
      reached(`workflow:${notice.event.kind}${'node' in notice.event ? `:${notice.event.node}` : ''}`);
      return;
    }
    if (notice.kind !== 'Event' || notice.actor !== MAIN_AGENT) return;
    const event = notice.event;
    const index = 'ref' in event && event.ref.kind === 'Code' ? `:${event.ref.index}` : '';
    const hook = event.kind === 'egress_hook' ? `:${event.hook.hook}` : '';
    reached(`${event.kind}${index}${hook}`);
  },
});
opened.session.send(prompt, 'Next');
