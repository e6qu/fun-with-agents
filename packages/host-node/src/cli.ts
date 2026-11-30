#!/usr/bin/env node
// The command line (M5 lists the CLI; this is its first form): run one prompt,
// chat, or print a session's log. It is one client of the session, like any other.

import { readFileSync } from 'node:fs';
import process from 'node:process';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { utf8Decode } from '@fwa/core';
import type { AgentEvent } from '@fwa/core';
import { anthropicProvider } from '@fwa/provider-anthropic';
import { openaiProvider } from '@fwa/provider-openai';
import { ClientService, MAIN_AGENT, NoticeFanout, clientHttpHandler } from '@fwa/runtime';
import type { SessionNotice } from '@fwa/runtime';
import { openNodeSession } from './open-session.ts';
import type { NodeSession } from './open-session.ts';
import { lineTelemetry, silentTelemetry } from './ports.ts';
import { startServer } from './server.ts';
import { webClientAssets } from './ui-assets.ts';

const USAGE = `usage:
  fwa run  --config <file> --dir <session directory> "<prompt>"
  fwa chat --config <file> --dir <session directory>
  fwa log  --config <file> --dir <session directory>
  fwa serve --config <file> --dir <session directory> --listen <host>:<port>
            --token-env <variable> --follow-queue <frames>

Every option is required. \`serve\` runs the session behind the client protocol
and the web client: the token every client must present is read from the
environment variable named, and --follow-queue is how many frames may wait
for one slow client before it is made to reattach. Secrets are read from the
environment variables the configuration names, by the egress proxy alone.`;

function text(bytes: Uint8Array): string {
  const decoded = utf8Decode(bytes);
  return decoded.kind === 'Text' ? decoded.text : `[${bytes.length} bytes]`;
}

function oneLine(value: string, limit: number): string {
  const flat = value.replaceAll('\n', ' ');
  return flat.length > limit ? `${flat.slice(0, limit)}…` : flat;
}

function describe(event: AgentEvent): string | undefined {
  switch (event.kind) {
    case 'tool_call':
      return event.ref.kind === 'System' ? undefined : `→ ${event.invocation.tool}${event.ref.kind === 'Code' ? ' (from code)' : ''}`;
    case 'tool_result':
      return event.ref.kind === 'System' ? undefined : `  ${event.outcome.kind === 'Succeeded' ? 'ok' : 'failed'}: ${oneLine(text(event.outcome.content.bytes), 160)}`;
    case 'policy_denied':
      return `  denied: ${event.denial.kind}`;
    case 'tool_outcome_unknown':
      return '  outcome unknown';
    case 'limit_reached':
      return `! limit reached: ${event.bound} (${event.value} of ${event.limit})`;
    case 'loop_detected':
      return `! loop ${event.stage === 'Warned' ? 'warning' : 'stop'}: ${event.pattern}, ${event.detail}`;
    case 'compaction':
      return `~ context compacted at ${event.contextTokens} tokens`;
    case 'error':
      return `! error: ${event.error.kind}${event.error.kind === 'ModelFailed' && event.error.failure.kind === 'ProviderError' ? ` (${event.error.failure.status} ${event.error.failure.detail})` : ''}`;
    case 'stopped':
      return event.reason.kind === 'Completed' ? undefined : `! stopped: ${event.reason.kind}${'detail' in event.reason ? ` (${event.reason.detail})` : ''}`;
    default:
      return undefined;
  }
}

async function open(configFile: string, directory: string, notify: (notice: SessionNotice) => void, trace: boolean): Promise<NodeSession> {
  return openNodeSession({
    directory,
    session: 'main',
    configText: readFileSync(configFile, 'utf8'),
    environment: process.env,
    fetch: globalThis.fetch,
    providers: [anthropicProvider(), openaiProvider()],
    telemetry: trace ? lineTelemetry((line) => process.stderr.write(`${line}\n`)) : silentTelemetry,
    notify,
    diagnostics: (line) => process.stderr.write(line),
  });
}

async function serve(configFile: string, directory: string, listen: string | undefined, tokenEnv: string | undefined, followQueue: string | undefined, trace: boolean): Promise<number> {
  const address = listen === undefined ? null : /^(.+):([0-9]{1,5})$/.exec(listen);
  if (address === null || tokenEnv === undefined || followQueue === undefined || !/^[1-9][0-9]{0,8}$/.test(followQueue)) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  const host = (address[1] ?? '').replace(/^\[(.*)\]$/, '$1');
  const port = Number(address[2]);
  const token = process.env[tokenEnv];
  if (token === undefined || token === '') throw new Error(`the environment variable ${tokenEnv}, named by --token-env, is not set`);

  const fanout = new NoticeFanout();
  const opened = await open(
    configFile,
    directory,
    (notice) => {
      if (notice.kind === 'Fault') process.stderr.write(`! core fault in ${notice.actor}: ${notice.detail}\n`);
      fanout.publish(notice);
    },
    trace,
  );
  const service = new ClientService(opened.session, fanout, { followQueueLimit: Number(followQueue) });
  const server = await startServer({
    host,
    port,
    api: await clientHttpHandler(service, token),
    assets: webClientAssets(),
    diagnostics: (line) => process.stderr.write(line),
  });
  process.stderr.write(`serving the session in ${directory} at http://${host.includes(':') ? `[${host}]` : host}:${server.port}/ (the token is in ${tokenEnv})\n`);

  await new Promise<void>((resolve) => {
    process.once('SIGINT', resolve);
    process.once('SIGTERM', resolve);
  });
  await server.close();
  await opened.workspace.terminate();
  return 0;
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      config: { type: 'string' },
      dir: { type: 'string' },
      trace: { type: 'boolean' },
      listen: { type: 'string' },
      'token-env': { type: 'string' },
      'follow-queue': { type: 'string' },
    },
  });
  const [command, ...rest] = positionals;
  if (command === undefined || values.config === undefined || values.dir === undefined || !['run', 'chat', 'log', 'serve'].includes(command)) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }

  if (command === 'serve') return serve(values.config, values.dir, values.listen, values['token-env'], values['follow-queue'], values.trace === true);

  let stopped: () => void = () => undefined;
  let midLine = false;
  const notify = (notice: SessionNotice): void => {
    if (notice.kind === 'Delta') {
      process.stdout.write(notice.text);
      midLine = !notice.text.endsWith('\n');
      return;
    }
    if (notice.kind === 'Fault') {
      process.stderr.write(`! core fault in ${notice.actor}: ${notice.detail}\n`);
      return;
    }
    if (notice.kind !== 'Event' || notice.actor !== MAIN_AGENT) return;
    const line = describe(notice.event);
    if (line !== undefined) {
      if (midLine) process.stdout.write('\n');
      midLine = false;
      process.stderr.write(`${line}\n`);
    }
    if (notice.event.kind === 'stopped') {
      if (midLine) process.stdout.write('\n');
      midLine = false;
      stopped();
    }
  };

  const opened = await open(values.config, values.dir, notify, values.trace === true);
  const finish = async (code: number): Promise<number> => {
    await opened.workspace.terminate();
    return code;
  };
  const turnEnds = (): Promise<void> =>
    new Promise((resolve) => {
      stopped = resolve;
    });

  if (command === 'log') {
    for (const event of opened.session.read(MAIN_AGENT, 0, Number.MAX_SAFE_INTEGER)) {
      process.stdout.write(`${event.seq}\t${event.kind}\t${describe(event) ?? ''}\n`);
    }
    return finish(0);
  }

  if (command === 'run') {
    const prompt = rest.join(' ');
    if (prompt === '') {
      process.stderr.write(`${USAGE}\n`);
      return finish(2);
    }
    const done = turnEnds();
    opened.session.send(prompt, 'Next');
    await done;
    const phase = opened.session.stateOf(MAIN_AGENT).phase;
    return finish(phase.kind === 'Stopped' && phase.reason.kind === 'Completed' ? 0 : 1);
  }

  const lines = createInterface({ input: process.stdin, output: process.stderr, prompt: '> ' });
  lines.prompt();
  for await (const line of lines) {
    if (line.trim() === '') {
      lines.prompt();
      continue;
    }
    const done = turnEnds();
    opened.session.send(line, 'Next');
    await done;
    lines.prompt();
  }
  return finish(0);
}

main().then(
  (code) => process.exit(code),
  (cause: unknown) => {
    process.stderr.write(`${cause instanceof Error ? cause.message : String(cause)}\n`);
    process.exit(1);
  },
);
