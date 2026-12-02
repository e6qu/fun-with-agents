#!/usr/bin/env node
// The command line's entry on Node: `node packages/hosts/host-node/src/cli/cli.ts run|chat|log|serve|record|records|decisions|sandbox|relay|mcp|egress ...`.

import process from 'node:process';
import { runCli } from './cli-main.ts';
import { egressCommand } from './cli-egress.ts';
import { mcpCommand } from './cli-mcp.ts';
import { relay } from './cli-relay.ts';
import { serve } from './cli-serve.ts';
import { INTEROP_USAGE, RELAY_USAGE, SERVE_USAGE } from './usage.ts';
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

if (process.argv[2] === 'mcp') {
  // Serves another agent over standard input and output (29.3): nothing but the protocol is written to standard output.
  exitWith(mcpCommand(nodeHost(), { kind: 'Node', binary: process.execPath }, process.argv.slice(3)));
} else if (process.argv[2] === 'egress') {
  // The egress proxy alone, for another agent's model calls (29.4): it runs no session.
  exitWith(egressCommand(process.argv.slice(3)));
} else if (process.argv[2] === 'relay') {
  // The relay runs no session, so it takes no session directory and is not one of the session's commands.
  exitWith(relay(process.argv.slice(3)));
} else {
  // A `Local` evaluator's harness is a Node program: it runs on this same binary.
  runCli(nodeHost(), { kind: 'Serves', usage: `${SERVE_USAGE}\n\n${RELAY_USAGE}\n\n${INTEROP_USAGE}`, serve }, { kind: 'Node', binary: process.execPath });
}
