#!/usr/bin/env node
// The command line's entry on Node: `node packages/hosts/host-node/src/cli/cli.ts run|chat|log|serve|record|records|decisions|sandbox|relay|mcp|egress|rpc|acp|sessions|login|logout ...`.

// First: before any vendor SDK makes a client.
import './vendor-environment.ts';
import process from 'node:process';
import { runCli } from './cli-main.ts';
import { egressCommand } from './cli-egress.ts';
import { mcpCommand } from './cli-mcp.ts';
import { relay } from './cli-relay.ts';
import { serve } from './cli-serve.ts';
import { INTEROP_USAGE, LOCAL_USAGE, LOGIN_USAGE, RELAY_USAGE, SERVE_USAGE } from './usage.ts';
import { nodeHost } from '../hosts/node-host.ts';

function exitWith(running: Promise<number>): void {
  running.then(
    (code) => process.exit(code),
    (cause: unknown) => {
      process.stderr.write(`${cause instanceof Error ? cause.message : String(cause)}\n`);
      process.exit(1);
    },
  );
}

if (process.argv[2] === 'local') {
  exitWith(import('./cli-local.ts').then(({ localCommand }) => localCommand(process.argv.slice(3))));
} else if (process.argv[2] === 'mcp') {
  // Serves another agent over standard input and output (29.3): nothing but the protocol is written to standard output.
  exitWith(mcpCommand(nodeHost(), { kind: 'Node', binary: process.execPath }, process.argv.slice(3)));
} else if (process.argv[2] === 'rpc' || process.argv[2] === 'acp') {
  // A session for another program over standard input and output (29.5): as for mcp, standard output is the protocol's.
  const command = process.argv[2];
  const harness = { kind: 'Node', binary: process.execPath } as const;
  exitWith(
    command === 'rpc'
      ? import('./cli-rpc.ts').then(({ rpcCommand }) => rpcCommand(nodeHost(), harness, process.argv.slice(3)))
      : import('./cli-acp.ts').then(({ acpCommand }) => acpCommand(nodeHost(), harness, process.argv.slice(3))),
  );
} else if (process.argv[2] === 'sessions') {
  // Lists and forks the sessions of a directory of sessions (30.6); it opens none of them.
  exitWith(import('./cli-sessions.ts').then(({ sessionsCommand }) => sessionsCommand(process.argv.slice(3))));
} else if (process.argv[2] === 'login' || process.argv[2] === 'logout') {
  // Signs in with ChatGPT, for the egress proxy to renew (24.4): it opens no session.
  const command = process.argv[2];
  exitWith(import('./cli-login.ts').then(({ loginCommand }) => loginCommand(command, process.argv.slice(3))));
} else if (process.argv[2] === 'egress') {
  // The egress proxy alone, for another agent's model calls (29.4): it runs no session.
  exitWith(egressCommand(process.argv.slice(3)));
} else if (process.argv[2] === 'relay') {
  // The relay runs no session, so it takes no session directory and is not one of the session's commands.
  exitWith(relay(process.argv.slice(3)));
} else {
  // A `Local` evaluator's harness is a Node program: it runs on this same binary.
  runCli(nodeHost(), { kind: 'Serves', usage: `${SERVE_USAGE}\n\n${RELAY_USAGE}\n\n${INTEROP_USAGE}\n\n${LOGIN_USAGE}\n\n${LOCAL_USAGE}`, serve }, { kind: 'Node', binary: process.execPath });
}
