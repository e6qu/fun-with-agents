// `fwa acp`: an agent of the Agent Client Protocol over standard input and
// output, for an editor that starts it (29.5). The protocol is in
// `interop/acp/`; this is the process around it: its options, its own signals,
// and the sessions it opens in the directory of sessions.
//
// The process reports to its own signal files, in the directory of sessions,
// as `serve` and `egress serve` do: requests come before any session is open,
// and one process can have several open. Each session's turns are in that
// session's signals, under the span of the prompt that started them (OB2).

import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { parseArgs } from 'node:util';
import { signalRedactor } from '@fwa/egress';
import { nodeSecretStore } from '../sign-in/sign-in-store.ts';
import { sessionNameProblem } from './cli-main.ts';
import { openStdioSession, serveLines, stdioOptions, writeLine } from './cli-stdio.ts';
import { INTEROP_USAGE, parsedArguments } from './usage.ts';
import type { HarnessLauncher } from '../evaluation/local.ts';
import type { RuntimeHost } from '../hosts/runtime-host.ts';
import { AcpAgent } from '../interop/acp/acp-agent.ts';
import { buildVersion, openProcessSignals, stderrTelemetry } from '../observability/process-signals.ts';
import { hasSession } from '../session/session-directories.ts';
import { makePrivateDirectory } from '../session/private-directory.ts';
import { parseNodeSessionConfig } from '../session/node-config.ts';

/** Runs `fwa acp` with the arguments after its name, until the editor closes standard input. Returns the exit code. */
export async function acpCommand(host: RuntimeHost, harness: HarnessLauncher, args: readonly string[]): Promise<number> {
  const parsed = parsedArguments(() =>
    parseArgs({
      args: [...args],
      allowPositionals: true,
      options: {
        help: { type: 'boolean', short: 'h' },
        config: { type: 'string' },
        environment: { type: 'string' },
        workspace: { type: 'string' },
        workspaces: { type: 'string' },
        dir: { type: 'string' },
        'follow-queue': { type: 'string' },
        trace: { type: 'boolean' },
      },
    }),
  );
  const wrong = (reason: string): number => {
    // Standard output belongs to the protocol, even for a mistake.
    process.stderr.write(`fwa acp: ${reason}\n\n${INTEROP_USAGE}\n`);
    return 2;
  };
  if (!parsed.ok) return wrong(parsed.error);
  const { values, positionals } = parsed.value;
  if (values.help === true || positionals[0] === 'help') {
    process.stderr.write(`${INTEROP_USAGE}\n`);
    return 0;
  }
  if (positionals.length > 0) return wrong(`\`acp\` takes no arguments; it was given "${positionals.join(' ')}"`);
  const options = stdioOptions('acp', values);
  if (!options.ok) return wrong(options.error);
  const sessions = options.value.directory;

  const configText = readFileSync(options.value.config, 'utf8');
  const config = parseNodeSessionConfig(configText);
  makePrivateDirectory(sessions);
  const secretStore = nodeSecretStore(config.secrets, process.env);
  const signals = openProcessSignals({
    settings: config.observability,
    base: sessions,
    role: 'acp',
    // The same redaction as a session's: a prompt's text can hold what a secret's value is (OB5).
    redact: await signalRedactor(secretStore.ids, secretStore.secrets),
    also: stderrTelemetry((text) => process.stderr.write(text), options.value.trace),
    version: buildVersion(host),
    attributes: [['fwa.server.protocol', 'acp']],
    now: () => Date.now(),
  });
  const observe = signals.observer('server').with([['fwa.server.protocol', 'acp']]);

  const agent = new AcpAgent({
    write: writeLine,
    observe,
    open: (name) => openStdioSession(host, harness, options.value, join(sessions, name)),
    exists: (name) => hasSession(sessions, name),
    nameProblem: (name) => {
      const problem = sessionNameProblem(name);
      return problem.kind === 'Some' ? problem.value : undefined;
    },
    newName: () => `acp-${randomUUID()}`,
    version: buildVersion(host),
    failed: (cause) => {
      observe.error(`fwa acp failed while answering: ${cause instanceof Error ? (cause.stack ?? cause.message) : String(cause)}`);
      process.exit(1);
    },
  });
  process.stderr.write(`fwa acp: sessions in ${sessions}\n`);
  // A prompt still running when the editor closes its end is let finish, as for `fwa rpc`; after a signal it is not.
  try {
    if ((await serveLines((text) => agent.receive(text))) === 'InputEnded') await agent.untilAtRest();
  } finally {
    agent.close();
    for (const opened of agent.open()) await opened.workspace.terminate();
  }
  return 0;
}
