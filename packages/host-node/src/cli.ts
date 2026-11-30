#!/usr/bin/env node
// The command line's entry on Node: `node packages/host-node/src/cli.ts run|chat|log|serve ...`.

import { runCli } from './cli-main.ts';
import { SERVE_USAGE, serve } from './cli-serve.ts';
import { nodeHost } from './node-host.ts';

runCli(nodeHost(), { kind: 'Serves', usage: SERVE_USAGE, serve });
