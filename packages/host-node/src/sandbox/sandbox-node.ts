// A named sandbox's process on Node (section 28): `node sandbox-node.ts <sandboxes> <name>`.
// The command line starts it; nothing else should.

import { runSandboxEntry } from './sandbox-entry.ts';
import { nodeHost } from '../hosts/node-host.ts';

runSandboxEntry(nodeHost());
