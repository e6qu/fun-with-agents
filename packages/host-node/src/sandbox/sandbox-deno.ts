// A named sandbox's process on Deno (section 28), under the permissions
// `denoSandboxPermissions` gives it. The command line starts it; nothing else should.

import { runSandboxEntry } from './sandbox-entry.ts';
import { denoHost } from '../hosts/deno-host.ts';

runSandboxEntry(denoHost());
