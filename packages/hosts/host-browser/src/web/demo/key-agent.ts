// The agent's Worker of the demo with a visitor's own key: the shipped agent,
// with the two vendors' SDKs behind the provider port, reading the boot file
// of the vendor its address names (`agent.js?vendor=claude`). The key is
// asked of the page, which holds the one the visitor gave. A workspace ID
// given with a Claude key is in the address too (`&workspace=`): it is not a
// secret, and goes into the configuration as the header sent beside the key.

import { anthropicProvider } from '@fwa/provider-anthropic';
import { openaiProvider } from '@fwa/provider-openai';
import { startAgent } from '../agent.ts';
import { workerScope } from '../worker-api.ts';
import { DEMO_BOOT, DEMO_KEY_NAMES, WORKSPACE_ID_PARAMETER, logDirectoryIn, vendorIn } from './boot.ts';
import { withWorkspaceId } from './workspace-id.ts';

const address = new URL(workerScope().location.href);
const vendor = vendorIn(address.search);
if (vendor === undefined) throw new Error(`the demo's agent was started without a vendor it has: ${address.search}`);
const workspace = address.searchParams.get(WORKSPACE_ID_PARAMETER);
if (workspace !== null && vendor !== 'claude') throw new Error('a workspace ID goes with a Claude key only');
startAgent({
  providers: [anthropicProvider(), openaiProvider()],
  boot: DEMO_BOOT[vendor],
  logDirectory: logDirectoryIn(address.search),
  configure: (config) => (workspace === null ? config : withWorkspaceId(config, DEMO_KEY_NAMES.claude, workspace)),
  opened: () => undefined,
});
