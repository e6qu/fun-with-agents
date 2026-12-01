// The command line's entry on Deno. `deno-launch.ts` starts it with the
// narrowest permissions it runs with (`denoAgentPermissions` in `deno-host.ts`).

import { runCli } from './cli-main.ts';
import { denoHost } from '../hosts/deno-host.ts';

// The Deno agent is started without permission to listen, so it does not serve.
// The harness of a `Local` evaluator is a Node program, and this process may start only Deno and git.
runCli(denoHost(), { kind: 'NoServer' }, { kind: 'Unavailable', why: 'the Local evaluator runs the harness with Node, and the Deno command line may start only Deno and git; use the Node command line' });
