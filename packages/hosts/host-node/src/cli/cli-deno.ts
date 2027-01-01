// The command line's entry on Deno. `deno-launch.ts` starts it with the
// narrowest permissions it runs with (`denoAgentPermissions` in `deno-host.ts`).

// First: before any vendor SDK makes a client.
import './deno-environment.ts';
import process from 'node:process';
import { runCli } from './cli-main.ts';
import { serve } from './cli-serve.ts';
import { SERVE_USAGE } from './usage.ts';
import { denoHost } from '../hosts/deno-host.ts';

// The launcher grants `serve` the one address it listens on; every other command may listen nowhere.
// The harness of a `Local` evaluator is a Node program, and this process may start only Deno and git.
const staging = process.argv[2]?.match(/^--staging-id=([a-f0-9-]{36})$/)?.[1];
if (staging) process.argv.splice(2, 1);
runCli(
  denoHost(),
  { kind: 'Serves', usage: SERVE_USAGE, serve },
  { kind: 'Unavailable', why: 'the Local evaluator runs the harness with Node, and the Deno command line may start only Deno and git; use the Node command line' },
  staging,
);
