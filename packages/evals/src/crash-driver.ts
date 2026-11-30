// Runs a scripted session in its own process and kills that process, with
// SIGKILL, at a chosen event. Killing is the only way a test stops a component
// (design 13): there is no clean shutdown to exercise.
//
// usage: node crash-driver.ts <directory> <config file> <script file> <prompt> <die-at>
// `die-at` names an event as `kind` or `kind:index`, for calls made from code.

import { readFileSync } from 'node:fs';
import process from 'node:process';
import { openNodeSession, silentTelemetry } from '@fwa/host-node';
import { hostUnderTest } from '@fwa/host-node/testing';
import { scriptedProvider } from './scripted.ts';
import type { ScriptedReply } from './scripted.ts';

const [directory, configFile, scriptFile, prompt, dieAt] = process.argv.slice(2);
if (directory === undefined || configFile === undefined || scriptFile === undefined || prompt === undefined || dieAt === undefined) {
  throw new Error('usage: crash-driver <directory> <config file> <script file> <prompt> <die-at>');
}

function isScript(value: unknown): value is ScriptedReply[] {
  return Array.isArray(value);
}
const script: unknown = JSON.parse(readFileSync(scriptFile, 'utf8'));
if (!isScript(script)) throw new Error('the script file does not hold a list of replies');

const opened = await openNodeSession({
  host: hostUnderTest(),
  directory,
  session: 'test',
  configText: readFileSync(configFile, 'utf8'),
  environment: {},
  fetch: async () => {
    throw new Error('offline');
  },
  providers: [scriptedProvider('anthropic', script).provider],
  telemetry: silentTelemetry,
  diagnostics: (text) => process.stderr.write(text),
  notify: (notice) => {
    if (notice.kind !== 'Event') return;
    const event = notice.event;
    const index = 'ref' in event && event.ref.kind === 'Code' ? `:${event.ref.index}` : '';
    const label = `${event.kind}${index}`;
    process.stdout.write(`${label}\n`);
    // The event is committed. Die here, before any of its effects is performed.
    if (label === dieAt) process.kill(process.pid, 'SIGKILL');
  },
});
opened.session.send(prompt, 'Next');
