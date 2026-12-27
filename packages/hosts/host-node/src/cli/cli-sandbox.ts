// `fwa sandbox`: making, starting, stopping and looking at named sandboxes
// (section 28). A session is allocated to one with `--sandbox <name>
// --sandboxes <directory>` on `run`, `chat` and `serve`; without them it has a
// sandbox of its own.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { parseArgs } from 'node:util';
import type { RuntimeHost } from '../hosts/runtime-host.ts';
import { describeConfigError, parseRealmSettings } from '@fwa/runtime';
import { askSandbox, createAdvice, sandboxSettingsOf } from '../sandbox/sandbox-client.ts';
import { ensureWorkspace, makeSandbox, namedSandboxPaths, sandboxStatus, startSandbox } from '../sandbox/sandbox-launch.ts';
import { processLockHeld } from '../sandbox/process-lock.ts';
import type { SandboxStatus } from '../sandbox/sandbox-protocol.ts';
import { openSandboxRecords } from '../sandbox/sandbox-records.ts';
import { SANDBOX_USAGE, WORKSPACE_USAGE, parsedArguments } from './usage.ts';
import { sandboxNameProblem } from '../sandbox/pure/sandbox-rules.ts';
import { sandboxPlaceProblem } from '../sandbox/sandbox-ownership.ts';
import { renderChecks, verifyContainment } from '../sandbox/sandbox-verify.ts';
import { readPolicyConfig } from './cli-policy.ts';

function print(line: string): void {
  process.stdout.write(`${line}\n`);
}

function describeStatus(status: SandboxStatus, subject: string): readonly string[] {
  return [
    `${subject} "${status.name}" (${status.id})`,
    `  process: running; realm: ${status.realm.toLowerCase()}; working tree: layer ${status.tree === '' ? '(not made yet)' : status.tree}; programs waiting: ${status.waiting}`,
    ...status.members.map((member) => `  ${member.member}: session "${member.session}" in ${member.directory} (${member.connected === 'Connected' ? 'connected' : 'not connected'})`),
  ];
}

/** Runs one `fwa sandbox` command and returns its exit code. */
export async function sandboxCommand(host: RuntimeHost, args: readonly string[], workspace = false): Promise<number> {
  const subject = workspace ? 'workspace' : 'sandbox';
  const usage = workspace ? WORKSPACE_USAGE : SANDBOX_USAGE;
  const parsed = parsedArguments(() =>
    parseArgs({ args: [...args], allowPositionals: true, options: { help: { type: 'boolean', short: 'h' }, sandboxes: { type: 'string' }, workspaces: { type: 'string' }, config: { type: 'string' } } }),
  );
  if (parsed.ok && (parsed.value.values.help === true || parsed.value.positionals[0] === 'help')) {
    print(usage);
    return 0;
  }
  const refuse = (reason: string): number => {
    process.stderr.write(`fwa ${subject}: ${reason}\n\n${usage}\n`);
    return 2;
  };
  if (!parsed.ok) return refuse(parsed.error);
  const { values, positionals } = parsed.value;
  const [command, name, ...extra] = positionals;
  if (workspace ? values.sandboxes !== undefined : values.workspaces !== undefined) return refuse('use --workspaces with workspace and --sandboxes with sandbox');
  const sandboxes = workspace ? values.workspaces : values.sandboxes;
  if (command === undefined) return refuse('no command was given');
  if (!['create', 'start', 'stop', 'status', 'list', 'verify'].includes(command)) return refuse(`there is no command "${command}"`);
  if (workspace && command === 'verify') return refuse('use fwa sandbox verify for containment checks');
  if (workspace && sandboxes === undefined) return refuse('give --workspaces <directory>');
  if (sandboxes === undefined) return refuse(`\`${command}\` needs --sandboxes <directory>`);
  if (extra.length > 0) return refuse(`\`${command}\` takes one ${subject}'s name; it was given "${[name, ...extra].join(' ')}"`);
  if (values.config !== undefined && command !== 'create' && command !== 'verify') return refuse('--config is an option of `create` and `verify` only');

  if (command === 'verify') {
    if (name !== undefined) return refuse(`\`verify\` takes no name; it was given "${name}"`);
    if (values.config === undefined) return refuse('`verify` needs --config <file>, the configuration sessions are opened with');
    const configFile = resolve(values.config);
    const config = readPolicyConfig(configFile);
    // Its realm is made in the directory of sandboxes, under a name no sandbox can have, and removed after.
    mkdirSync(resolve(sandboxes), { recursive: true, mode: 0o700 });
    const scratch = mkdtempSync(join(resolve(sandboxes), '.verify-'));
    try {
      const checks = verifyContainment(host, config, configFile, scratch);
      print(`# containment of a realm on ${host.name}, started with the realm settings of ${values.config}`);
      for (const line of renderChecks(checks)) print(line);
      const failed = checks.filter((check) => !check.passed).length;
      print(failed === 0 ? `# every check passed (${checks.length})` : `# ${failed} of ${checks.length} checks failed`);
      return failed === 0 ? 0 : 1;
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  if (command === 'list') {
    if (name !== undefined) return refuse(`\`list\` takes no name; it was given "${name}"`);
    if (!existsSync(sandboxes)) {
      print(`no ${workspace ? 'workspaces' : 'sandboxes'}: ${sandboxes} does not exist`);
      return 0;
    }
    for (const entry of readdirSync(sandboxes, { withFileTypes: true }).filter((item) => item.isDirectory()).map((item) => item.name).sort()) {
      // What else is in the directory (`lost+found`, `.git`) is not a sandbox, and no name of one.
      if (sandboxNameProblem(entry).kind === 'Some') continue;
      const paths = namedSandboxPaths({ sandboxes, name: entry });
      if (!existsSync(paths.records)) continue;
      // Its socket is not asked: what answers there is another user's, or could be (C1).
      const unsafe = sandboxPlaceProblem(sandboxes, paths.directory);
      if (unsafe.kind === 'Some') {
        print(`${entry}\tnot asked: ${unsafe.value}`);
        continue;
      }
      const status = await sandboxStatus(paths, 2_000);
      if (status === undefined) {
        const records = openSandboxRecords(paths.records);
        print(`${entry}\t${processLockHeld(paths.lock) ? 'not answering' : 'stopped'}\t${records.members().length} sessions`);
        records.close();
      } else {
        print(`${entry}\trunning\t${status.members.length} sessions, ${status.members.filter((member) => member.connected === 'Connected').length} connected`);
      }
    }
    return 0;
  }

  if (name === undefined) return refuse(`\`${command}\` needs the ${subject}'s name`);
  const problem = sandboxNameProblem(name);
  if (problem.kind === 'Some') return refuse(problem.value);
  const sandbox = { sandboxes, name };
  const paths = namedSandboxPaths(sandbox);
  // C1: nothing in a sandbox's directory is believed, and nothing is sent to its socket, unless the directory is this user's alone.
  const unsafe = sandboxPlaceProblem(sandboxes, paths.directory);
  if (unsafe.kind === 'Some') {
    process.stderr.write(`fwa ${subject}: ${unsafe.value}\n`);
    return 1;
  }
  if (workspace && command !== 'create' && !existsSync(paths.records)) throw new Error(`workspace "${name}" does not exist`);
  // A process that holds the sandbox's lock and does not answer on its socket: neither running as it should, nor gone.
  const notAnswering = (): number => {
    process.stderr.write(`${subject} "${name}" has a process that does not answer on ${paths.socket}: it holds ${paths.lock}. Look in ${paths.log}; ending that process lets the sandbox be started again\n`);
    return 1;
  };
  switch (command) {
    case 'create': {
      if (values.config === undefined) return refuse('`create` needs --config <file>, the realm settings the sandbox is made with');
      if (workspace) {
        const { parseNodeSessionConfig } = await import('../session/node-config.ts');
        const config = parseNodeSessionConfig(readFileSync(values.config, 'utf8'));
        makeSandbox(sandbox, sandboxSettingsOf(config), config.sandboxIdleStopMs, config.observability);
        print(`workspace "${name}" created in ${paths.directory}. ${host.name === 'node' ? 'It starts on first use.' : 'Use fwa workspace start before joining.'}`);
        return 0;
      }
      // The file has the realm settings and nothing else: a session's whole configuration is refused, not read in part (29.2).
      const realm = parseRealmSettings(readFileSync(values.config, 'utf8'));
      if (!realm.ok) throw new Error(describeConfigError(realm.error));
      const settings = sandboxSettingsOf(realm.value);
      makeSandbox(sandbox, settings, realm.value.sandboxIdleStopMs, realm.value.observability);
      await startSandbox(host, sandbox, 'Detached');
      print(`${subject} "${name}" is made and running in ${paths.directory}`);
      return 0;
    }
    case 'start':
      if (workspace) await ensureWorkspace(host, sandbox);
      else await startSandbox(host, sandbox, 'Detached');
      print(`${subject} "${name}" is running`);
      return 0;
    case 'stop': {
      if (workspace && existsSync(paths.records) && !processLockHeld(paths.lock)) {
        print(`workspace "${name}" is already stopped`);
        return 0;
      }
      if (!existsSync(paths.records)) throw new Error(createAdvice(sandbox));
      const answer = await askSandbox(paths.socket, { kind: 'Stop' }, 5_000);
      if (answer.kind === 'None') {
        if (processLockHeld(paths.lock)) return notAnswering();
        process.stderr.write(`${subject} "${name}" is not running\n`);
        return 1;
      }
      // Stopped is when nothing answers any more.
      let answering = true;
      for (let tries = 0; tries < 100; tries++) {
        answering = (await sandboxStatus(paths, 1_000)) !== undefined;
        if (!answering) break;
        await new Promise((done) => setTimeout(done, 100));
      }
      if (answering) {
        process.stderr.write(`${subject} "${name}" was asked to stop and still answers on ${paths.socket}\n`);
        return 1;
      }
      print(`${subject} "${name}" is stopped; the sessions in it fail their next request until it is started again`);
      return 0;
    }
    case 'status': {
      if (!existsSync(paths.records)) throw new Error(createAdvice(sandbox));
      const status = await sandboxStatus(paths, 2_000);
      if (status !== undefined) {
        for (const line of describeStatus(status, subject)) print(line);
        return 0;
      }
      const records = openSandboxRecords(paths.records);
      const tree = records.tree();
      print(`${subject} "${records.name}" (${records.id})`);
      print(`  process: ${processLockHeld(paths.lock) ? `does not answer (it holds ${paths.lock}; see ${paths.log})` : 'not running'}; working tree: layer ${tree.kind === 'Some' ? tree.value : '(not made yet)'}`);
      for (const member of records.members()) print(`  ${member.id}: session "${member.session}" in ${member.directory}`);
      records.close();
      return 0;
    }
    default:
      return refuse(`there is no command "${command}"`);
  }
}
