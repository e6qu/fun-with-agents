// `fwa mcp serve`: this agent's tools for another agent, over MCP on standard
// input and output (29.3, I3). The other agent's model chooses the calls;
// this process checks each one against one declared role's policy, hooks and
// bounds, runs it in the session's sandbox, and writes it to the session's
// log. The session is an ordinary one: `fwa log` reads it.
//
// The role is given on the command line and replaces the configuration's
// root role for this session. A session made by `mcp serve` keeps its role:
// it is written in the session directory, and a different one is refused.
//
// With `--project <dir>` the directory is imported into the session (30.1)
// before the first call is served, so that an agent whose MCP settings start
// this process works on the project with nothing run beforehand. It is
// imported once: a session whose latest import is that directory is served as
// it is, and one whose latest import is another directory is refused.

import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { parseArgs } from 'node:util';
import { none, some } from '@fwa/core';
import type { Option } from '@fwa/core';
import { configuredEvaluation } from '../evaluation/evaluators.ts';
import type { HarnessLauncher } from '../evaluation/local.ts';
import type { RuntimeHost } from '../hosts/runtime-host.ts';
import { McpBridge } from '../mcp/mcp-bridge.ts';
import { McpStdioServer } from '../mcp/mcp-stdio-server.ts';
import { sandboxNameProblem } from '../sandbox/pure/sandbox-rules.ts';
import type { NamedSandbox } from '../sandbox/sandbox-client.ts';
import { parseNodeSessionConfig } from '../session/node-config.ts';
import { openNodeSession, openNodeSessionInSandbox } from '../session/open-session.ts';
import type { NodeSession, NodeSessionOptions } from '../session/open-session.ts';
import { stderrTelemetry } from '../observability/process-signals.ts';
import { describeStop } from './cli-main.ts';
import { importDirectory } from './cli-project.ts';
import { makePrivateDirectory } from '../session/private-directory.ts';
import { holdSessionDirectory } from '../session/session-lock.ts';
import { readServedRole, saveMetadata } from '../session/session-metadata.ts';
import { serveLines } from './cli-stdio.ts';
import { INTEROP_USAGE, parsedArguments } from './usage.ts';

/** Tools that start another agent, which would need a model to run: a role holding one is not served. */
const SPAWNING = ['spawn', 'spawn_workflow', 'plan'];

/**
 * The configuration with `role` as its root role. Every other check is the
 * configuration's own, made when the session opens; these are said first
 * because the messages they give are clearer here.
 */
export function servedConfig(configText: string, role: string): string {
  const raw: unknown = JSON.parse(configText);
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('the configuration is not a JSON object');
  const config = parseNodeSessionConfig(configText);
  const found = config.roles.find((candidate) => candidate.name === role);
  if (found === undefined) throw new Error(`--role: the configuration has no role "${role}"; it has ${config.roles.map((candidate) => `"${candidate.name}"`).join(', ')}`);
  const spawning = found.tools.filter((tool) => SPAWNING.includes(tool));
  if (spawning.length > 0) throw new Error(`--role: role "${role}" holds ${spawning.join(' and ')}, and fwa mcp serve has no model to run a child agent with; serve a role without it`);
  return JSON.stringify({ ...raw, rootRole: role });
}

/** Refuses a session directory made for another role, or made by another command. */
function checkRole(directory: string, role: string): void {
  makePrivateDirectory(directory);
  holdSessionDirectory(directory);
  const recorded = readServedRole(directory);
  if (recorded !== undefined) {
    if (recorded !== role) throw new Error(`the session in ${directory} was made by fwa mcp serve for role "${recorded}"; serve it with --role ${recorded}, or use a new directory`);
    return;
  }
  if (existsSync(join(directory, 'session.sqlite'))) throw new Error(`the session in ${directory} was not made by fwa mcp serve; use a new directory (with --project <dir> to import a project into it)`);
  // Record the role before creating a database, so interrupted startup
  // never leaves a session that the same MCP client cannot reopen.
  saveMetadata(directory, 'mcp-serve-role', role);
}

/** Imports `project` into the session unless its latest import is that directory; refuses one whose latest import is another. */
async function importOnce(opened: NodeSession, project: string, directory: string): Promise<void> {
  // A move a crash cut short is finished, or dropped, before the latest import is read (K2).
  await opened.session.settled();
  const latest = opened.session.project.importBase();
  let wanted = resolve(project);
  try {
    wanted = realpathSync(wanted);
  } catch {
    // A directory that is not there is named by the import's own refusal below.
  }
  if (latest.ok) {
    if (latest.value.move.source === wanted) return;
    throw new Error(`--project: the session in ${directory} was imported from ${latest.value.move.source}, not ${wanted}; serve it with that --project, or use a new directory`);
  }
  const imported = await importDirectory(opened, project, (line) => process.stderr.write(`${line}\n`));
  if (!imported.ok) throw new Error(`--project: ${imported.error}`);
  process.stderr.write(`fwa mcp serve: ${imported.value}\n`);
}

interface ServeLine {
  readonly config: string;
  readonly directory: string;
  readonly role: string;
  readonly sandbox: Option<NamedSandbox>;
  readonly environment?: string;
  /** The host directory imported into the session before it is served. */
  readonly project: Option<string>;
}

function parseLine(args: readonly string[]): { readonly kind: 'Help' } | { readonly kind: 'Wrong'; readonly reason: string } | { readonly kind: 'Line'; readonly line: ServeLine } {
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
        role: { type: 'string' },
        sandbox: { type: 'string' },
        sandboxes: { type: 'string' },
        project: { type: 'string' },
      },
    }),
  );
  if (!parsed.ok) return { kind: 'Wrong', reason: parsed.error };
  const { values, positionals } = parsed.value;
  if (values.help === true || positionals[0] === 'help') return { kind: 'Help' };
  if (positionals[0] !== 'serve') return { kind: 'Wrong', reason: positionals[0] === undefined ? 'it needs the command: serve' : `there is no command "mcp ${positionals[0]}"` };
  if (positionals.length > 1) return { kind: 'Wrong', reason: `\`mcp serve\` takes no arguments; it was given "${positionals.slice(1).join(' ')}"` };
  if (values.config === undefined) return { kind: 'Wrong', reason: '`mcp serve` needs --config <file>' };
  if (values.dir === undefined) return { kind: 'Wrong', reason: '`mcp serve` needs --dir <session directory>' };
  if (values.role === undefined || values.role === '') return { kind: 'Wrong', reason: '`mcp serve` needs --role <role>' };
  const workspace = values.workspace !== undefined || values.workspaces !== undefined;
  if (workspace && (values.sandbox !== undefined || values.sandboxes !== undefined)) return { kind: 'Wrong', reason: 'choose either workspace or sandbox options' };
  const name = values.workspace ?? values.sandbox;
  const sandboxes = values.workspaces ?? values.sandboxes;
  if ((name === undefined) !== (sandboxes === undefined)) return { kind: 'Wrong', reason: workspace ? 'give both --workspace <name> and --workspaces <directory>' : '--sandbox <name> and --sandboxes <directory> go together: give both, or neither' };
  if (values.project === '') return { kind: 'Wrong', reason: '--project needs a directory' };
  if (name !== undefined) {
    const problem = sandboxNameProblem(name);
    if (problem.kind === 'Some') return { kind: 'Wrong', reason: problem.value };
  }
  const sandbox = name !== undefined && sandboxes !== undefined ? some({ name, sandboxes, ...(workspace ? { autoStart: true } : {}) }) : none;
  return { kind: 'Line', line: { ...(values.environment === undefined ? {} : { environment: values.environment }), config: values.config, directory: values.dir, role: values.role, sandbox, project: values.project === undefined ? none : some(values.project) } };
}

/** Runs `fwa mcp` with the arguments after its name, until the client closes standard input. Returns the exit code. */
export async function mcpCommand(host: RuntimeHost, harness: HarnessLauncher, args: readonly string[]): Promise<number> {
  const parsed = parseLine(args);
  if (parsed.kind === 'Help') {
    process.stderr.write(`${INTEROP_USAGE}\n`);
    return 0;
  }
  if (parsed.kind === 'Wrong') {
    // Standard output belongs to the protocol, even for a mistake.
    process.stderr.write(`fwa mcp: ${parsed.reason}\n\n${INTEROP_USAGE}\n`);
    return 2;
  }
  const { line } = parsed;
  const configText = servedConfig(readFileSync(line.config, 'utf8'), line.role);
  checkRole(line.directory, line.role);

  const bridge = new McpBridge({ describeStop });
  const options: NodeSessionOptions = {
    ...(line.environment === undefined ? {} : { executionEnvironment: (await import('./cli-environment.ts')).environmentOption(line.environment) }),
    host,
    directory: line.directory,
    session: 'main',
    configText,
    environment: process.env,
    fetch: globalThis.fetch,
    providers: bridge.providers(),
    evaluation: configuredEvaluation(parseNodeSessionConfig(configText), { harness, environment: process.env, now: () => Date.now() }),
    // Standard output is the protocol's: warnings and errors go to standard error, and every signal to the signal files (31).
    telemetry: stderrTelemetry((text) => process.stderr.write(text), false),
    notify: bridge.notify,
  };
  const opened = line.sandbox.kind === 'Some' ? await openNodeSessionInSandbox(options, line.sandbox.value) : await openNodeSession(options);
  try {
    if (line.project.kind === 'Some') await importOnce(opened, line.project.value, line.directory);
    bridge.attach(opened.session);

    const identity = { name: 'fwa', version: '0.1.0' };
    const instructions = `The tools of role "${line.role}" of an fwa session. Each call is checked against that role's policy and recorded in the session's log; a call the policy refuses comes back as an error that says why.`;
    const server = new McpStdioServer(bridge, identity, instructions, (text) => process.stdout.write(text), opened.signals.observer('server').with([['fwa.server.protocol', 'mcp']]));
    process.stderr.write(`fwa mcp serve: role "${line.role}", session in ${line.directory}\n`);

    // Split on LF alone (`readLines`): readline also ends a line at U+2028 and U+2029, which a JSON string may hold as they are.
    await serveLines((text) => server.receive(text));
    // The client has gone, or the process was told to end: a call still running is stopped as a user's stop does, and the session closes.
    bridge.stopAll();
    await server.settled();
  } finally {
    await opened.workspace.terminate();
  }
  return 0;
}
