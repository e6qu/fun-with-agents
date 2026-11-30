// The command line's entry on Deno. `deno-launch.ts` starts it with the
// narrowest permissions it runs with (`denoAgentPermissions` in `deno-host.ts`).

import { runCli } from './cli-main.ts';
import { denoHost } from '../hosts/deno-host.ts';

// The Deno agent is started without permission to listen, so it does not serve.
runCli(denoHost(), { kind: 'NoServer' });
