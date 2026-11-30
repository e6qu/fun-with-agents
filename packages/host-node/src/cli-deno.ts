// The command line's entry on Deno. `deno-launch.ts` starts it with the
// narrowest permissions it runs with (`denoAgentPermissions` in `deno-host.ts`).

import { runCli } from './cli-main.ts';
import { denoHost } from './deno-host.ts';

runCli(denoHost());
