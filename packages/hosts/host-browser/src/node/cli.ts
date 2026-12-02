#!/usr/bin/env node
// `fwa-browser serve`: serves the browser host's two origins (7.3). The agent
// then runs in whichever browser opens the app origin. With model access
// "relay", `fwa relay` is started beside it with the egress and browser
// settings of the same configuration, in a file of their own (29.2).

import { readFileSync } from 'node:fs';
import process from 'node:process';
import { parseArgs } from 'node:util';
import { observer } from '@fwa/runtime';
import { nodeHost, stderrTelemetry } from '@fwa/host-node';
import { ENTRIES } from './build.ts';
import { startBrowserHost } from './dev-server.ts';
import type { ListenAddress } from './dev-server.ts';

const USAGE = `usage:
  fwa-browser serve --config <file> --session <name>
                    --app-listen <host>:<port> --sandbox-listen <host>:<port>
                    --follow-queue <frames>

Every option is required. The two addresses are where the two origins the
configuration names (browser.appOrigin and browser.sandboxOrigin) are served;
they are never one address. No secret is given here: with model access "relay"
the keys are in the environment of \`fwa relay\`, and with "local-key" the page
asks for them and keeps them in the app origin's storage.`;

function address(text: string | undefined): ListenAddress | undefined {
  const parts = text === undefined ? null : /^(.+):([0-9]{1,5})$/.exec(text);
  if (parts === null) return undefined;
  return { host: (parts[1] ?? '').replace(/^\[(.*)\]$/, '$1'), port: Number(parts[2]) };
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      config: { type: 'string' },
      session: { type: 'string' },
      'app-listen': { type: 'string' },
      'sandbox-listen': { type: 'string' },
      'follow-queue': { type: 'string' },
    },
  });
  const app = address(values['app-listen']);
  const sandbox = address(values['sandbox-listen']);
  const followQueue = values['follow-queue'];
  if (positionals.length !== 1 || positionals[0] !== 'serve' || values.config === undefined || values.session === undefined || app === undefined || sandbox === undefined || followQueue === undefined || !/^[1-9][0-9]{0,8}$/.test(followQueue)) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  const running = await startBrowserHost({
    configText: readFileSync(values.config, 'utf8'),
    session: values.session,
    followQueue: Number(followQueue),
    app,
    sandbox,
    entries: ENTRIES,
    commit: nodeHost().commit,
    log: observer(stderrTelemetry((text) => process.stderr.write(text), false), 'server', Date.now),
  });
  process.stderr.write(`serving the app origin at ${app.host}:${running.app.port} and the sandbox origin at ${sandbox.host}:${running.sandbox.port}\n`);

  await new Promise<void>((resolve) => {
    process.once('SIGINT', resolve);
    process.once('SIGTERM', resolve);
  });
  await running.close();
  return 0;
}

main().then(
  (code) => process.exit(code),
  (cause: unknown) => {
    process.stderr.write(`${cause instanceof Error ? cause.message : String(cause)}\n`);
    process.exit(1);
  },
);
