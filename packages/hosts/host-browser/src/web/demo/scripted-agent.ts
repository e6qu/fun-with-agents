// The agent's Worker of the demo with no key: the shipped `startAgent`, with
// the demo's script in place of the vendors' SDKs (O6). It has no key and
// its configuration allows no request to a model's host. Each message the
// visitor sends plays the script from its start: the script sees the request
// from the last user message on. The subagents of its plan play theirs, and a
// judge passes what it is shown.

import { startAgent } from '../agent.ts';
import { DEMO_BOOT, logDirectoryIn } from './boot.ts';
import { workerScope } from '../worker-api.ts';
import { demoProvider } from './script.ts';

startAgent({ providers: [demoProvider()], boot: DEMO_BOOT.scripted, logDirectory: logDirectoryIn(new URL(workerScope().location.href).search), configure: (config) => config, opened: () => undefined });
