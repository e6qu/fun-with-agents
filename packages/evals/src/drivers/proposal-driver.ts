// Runs a scripted session that proposes a change to itself, in its own
// process, against the repository-host stand-in, and kills that process with
// SIGKILL at a chosen point (design 13, 18.3). The stand-in keeps its state in
// a file, so the test that started this sees what the host held when the
// process died.
//
// usage: node proposal-driver.ts <directory> <config file> <script file> <prompt> <die-at> <host state file>
// `die-at` is one of:
//   host:<n>             the host has applied its n-th request and not answered it
//   evaluation           the evaluation was asked for and the ticket not returned
//   call:<tool>:<k>      the main agent's k-th call of the tool is committed and not run
//   result:<tool>:<k>    the result of that call is committed
// The script file holds lists of replies by agent id.

import { readFileSync } from 'node:fs';
import process from 'node:process';
import { openNodeSession, silentTelemetry } from '@fwa/host-node';
import { hostUnderTest } from '@fwa/host-node/testing';
import { callKey, some } from '@fwa/core';
import { MAIN_AGENT } from '@fwa/runtime';
import { EXAMPLE_REPOSITORY } from '../fixtures/config.ts';
import { fakeRepositoryHost } from '../fixtures/repository-host.ts';
import { scriptedProviderByAgent } from '../scripted/scripted.ts';
import type { ScriptedReply } from '../scripted/scripted.ts';
import { acceptedEvidence, scriptedEvaluation } from '../scripted/scripted-evaluation.ts';
import { TEST_SECRETS } from '../fixtures/test-secrets.ts';

const [directory, configFile, scriptFile, prompt, dieAt, stateFile] = process.argv.slice(2);
if (directory === undefined || configFile === undefined || scriptFile === undefined || prompt === undefined || dieAt === undefined || stateFile === undefined) {
  throw new Error('usage: proposal-driver <directory> <config file> <script file> <prompt> <die-at> <host state file>');
}

function isScript(value: unknown): value is ScriptedReply[] {
  return Array.isArray(value);
}
function isScriptsByAgent(value: unknown): value is { readonly [agent: string]: ScriptedReply[] } {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && Object.values(value).every(isScript);
}
const script: unknown = JSON.parse(readFileSync(scriptFile, 'utf8'));
if (!isScriptsByAgent(script)) throw new Error('the script file does not hold lists of replies by agent');

function reached(label: string): void {
  process.stdout.write(`${label}\n`);
  if (label === dieAt) process.kill(process.pid, 'SIGKILL');
}

const host = fakeRepositoryHost({ ...EXAMPLE_REPOSITORY, token: TEST_SECRETS.FWA_REPOSITORY_TOKEN, stateFile: some(stateFile), applied: (count) => reached(`host:${String(count)}`) });
const evaluation = scriptedEvaluation(acceptedEvidence, () => reached('evaluation'));

const tools = new Map<string, string>();
const counts = new Map<string, number>();

const opened = await openNodeSession({
  host: hostUnderTest(),
  directory,
  session: 'test',
  configText: readFileSync(configFile, 'utf8'),
  environment: TEST_SECRETS,
  fetch: host.fetch,
  providers: [scriptedProviderByAgent('anthropic', script).provider],
  evaluation: some(evaluation.port),
  telemetry: silentTelemetry,
  diagnostics: (text) => process.stderr.write(text),
  notify: (notice) => {
    if (notice.kind !== 'Event' || notice.actor !== MAIN_AGENT) return;
    const event = notice.event;
    if (event.kind === 'tool_call') {
      const tool = event.invocation.tool;
      const nth = (counts.get(tool) ?? 0) + 1;
      counts.set(tool, nth);
      tools.set(callKey(event.ref), `${tool}:${String(nth)}`);
      reached(`call:${tool}:${String(nth)}`);
    }
    if (event.kind === 'tool_result') {
      const named = tools.get(callKey(event.ref));
      if (named !== undefined) reached(`result:${named}`);
    }
  },
});
opened.session.send(prompt, 'Next');
