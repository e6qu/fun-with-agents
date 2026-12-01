// `fwa sandbox`: making, starting, stopping and looking at named sandboxes
// (section 28). A session is allocated to one with `--sandbox <name>
// --sandboxes <directory>` on `run`, `chat` and `serve`; without them it has a
// sandbox of its own, as it always had.

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import process from 'node:process';
import { parseArgs } from 'node:util';
import type { RuntimeHost } from '../hosts/runtime-host.ts';
import { parseSessionConfig } from '../session/assemble-session.ts';
import { askSandbox, createAdvice, sandboxSettingsOf } from '../sandbox/sandbox-client.ts';
import { makeSandbox, namedSandboxPaths, sandboxStatus, startSandbox } from '../sandbox/sandbox-launch.ts';
import type { SandboxStatus } from '../sandbox/sandbox-protocol.ts';
import { openSandboxRecords } from '../sandbox/sandbox-records.ts';

export const SANDBOX_USAGE = `named sandboxes (sessions allocated to one share its working tree):
  fwa sandbox create <name> --sandboxes <directory> --config <file>
  fwa sandbox start  <name> --sandboxes <directory>
  fwa sandbox stop   <name> --sandboxes <directory>
  fwa sandbox status <name> --sandboxes <directory>
  fwa sandbox list          --sandboxes <directory>

\`create\` makes the sandbox with the realm settings of the configuration and
starts its process; \`start\` starts the process of one whose process has gone;
\`stop\` kills its realm and ends its process. Give \`run\`, \`chat\`, \`serve\`
(and the commands that read a session) --sandbox <name> --sandboxes <directory>
to put a session in it; without them a session has a sandbox of its own.`;

function print(line: string): void {
  process.stdout.write(`${line}\n`);
}

function describeStatus(status: SandboxStatus): readonly string[] {
  return [
    `sandbox "${status.name}" (${status.id})`,
    `  process: running; realm: ${status.realm.toLowerCase()}; working tree: layer ${status.tree === '' ? '(not made yet)' : status.tree}; programs waiting: ${status.waiting}`,
    ...status.members.map((member) => `  ${member.member}: session "${member.session}" in ${member.directory} (${member.connected === 'Connected' ? 'connected' : 'not connected'})`),
  ];
}

/** Runs one `fwa sandbox` command and returns its exit code. */
export async function sandboxCommand(host: RuntimeHost, args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args: [...args], allowPositionals: true, options: { sandboxes: { type: 'string' }, config: { type: 'string' } } });
  const [command, name, ...extra] = positionals;
  const sandboxes = values.sandboxes;
  const usage = (): number => {
    process.stderr.write(`${SANDBOX_USAGE}\n`);
    return 2;
  };
  if (sandboxes === undefined || extra.length > 0) return usage();

  if (command === 'list') {
    if (name !== undefined) return usage();
    if (!existsSync(sandboxes)) {
      print(`no sandboxes: ${sandboxes} does not exist`);
      return 0;
    }
    for (const entry of readdirSync(sandboxes, { withFileTypes: true }).filter((item) => item.isDirectory()).map((item) => item.name).sort()) {
      const paths = namedSandboxPaths({ sandboxes, name: entry });
      if (!existsSync(paths.records)) continue;
      const status = await sandboxStatus(paths, 2_000);
      if (status === undefined) {
        const records = openSandboxRecords(paths.records);
        print(`${entry}\tstopped\t${records.members().length} sessions`);
        records.close();
      } else {
        print(`${entry}\trunning\t${status.members.length} sessions, ${status.members.filter((member) => member.connected === 'Connected').length} connected`);
      }
    }
    return 0;
  }

  if (name === undefined) return usage();
  const sandbox = { sandboxes, name };
  const paths = namedSandboxPaths(sandbox);
  switch (command) {
    case 'create': {
      if (values.config === undefined) return usage();
      const settings = sandboxSettingsOf(parseSessionConfig(readFileSync(values.config, 'utf8')));
      makeSandbox(sandbox, settings);
      await startSandbox(host, sandbox, 'Detached');
      print(`sandbox "${name}" is made and running in ${paths.directory}`);
      return 0;
    }
    case 'start':
      if (values.config !== undefined) return usage();
      await startSandbox(host, sandbox, 'Detached');
      print(`sandbox "${name}" is running`);
      return 0;
    case 'stop': {
      if (values.config !== undefined) return usage();
      if (!existsSync(paths.records)) throw new Error(createAdvice(sandbox));
      const answer = await askSandbox(paths.socket, { kind: 'Stop' }, 5_000);
      if (answer.kind === 'None') {
        process.stderr.write(`sandbox "${name}" is not running\n`);
        return 1;
      }
      // Stopped is when nothing answers any more.
      for (let tries = 0; tries < 100 && (await sandboxStatus(paths, 1_000)) !== undefined; tries++) await new Promise((done) => setTimeout(done, 100));
      print(`sandbox "${name}" is stopped; the sessions in it fail their next request until it is started again`);
      return 0;
    }
    case 'status': {
      if (values.config !== undefined) return usage();
      if (!existsSync(paths.records)) throw new Error(createAdvice(sandbox));
      const status = await sandboxStatus(paths, 2_000);
      if (status !== undefined) {
        for (const line of describeStatus(status)) print(line);
        return 0;
      }
      const records = openSandboxRecords(paths.records);
      const tree = records.tree();
      print(`sandbox "${records.name}" (${records.id})`);
      print(`  process: not running; working tree: layer ${tree.kind === 'Some' ? tree.value : '(not made yet)'}`);
      for (const member of records.members()) print(`  ${member.id}: session "${member.session}" in ${member.directory}`);
      records.close();
      return 0;
    }
    default:
      return usage();
  }
}
