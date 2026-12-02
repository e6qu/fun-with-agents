#!/usr/bin/env node
// The command line's entry on Node: `node packages/hosts/host-node/src/cli/cli.ts run|chat|log|serve|record|records|decisions|sandbox|relay ...`.

import process from 'node:process';
import { runCli } from './cli-main.ts';
import { relay } from './cli-relay.ts';
import { serve } from './cli-serve.ts';
import { RELAY_USAGE, SERVE_USAGE } from './usage.ts';
import { nodeHost } from '../hosts/node-host.ts';

if (process.argv[2] === 'relay') {
  // The relay runs no session, so it takes no session directory and is not one of the session's commands.
  relay(process.argv.slice(3)).then(
    (code) => process.exit(code),
    (cause: unknown) => {
      process.stderr.write(`${cause instanceof Error ? cause.message : String(cause)}\n`);
      process.exit(1);
    },
  );
} else {
  // A `Local` evaluator's harness is a Node program: it runs on this same binary.
  runCli(nodeHost(), { kind: 'Serves', usage: `${SERVE_USAGE}\n\n${RELAY_USAGE}`, serve }, { kind: 'Node', binary: process.execPath });
}
