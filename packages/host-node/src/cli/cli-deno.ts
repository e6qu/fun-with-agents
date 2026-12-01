// The command line's entry on Deno. `deno-launch.ts` starts it with the
// narrowest permissions it runs with (`denoAgentPermissions` in `deno-host.ts`).

import { runCli } from './cli-main.ts';
import { SERVE_USAGE, serve } from './cli-serve.ts';
import { denoHost } from '../hosts/deno-host.ts';

// The launcher grants `serve` the one address it listens on; every other command may listen nowhere.
runCli(denoHost(), { kind: 'Serves', usage: SERVE_USAGE, serve });
