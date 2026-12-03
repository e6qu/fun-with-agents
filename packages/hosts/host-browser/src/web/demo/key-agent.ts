// The agent's Worker of the demo with a visitor's own key: the shipped agent,
// with the two vendors' SDKs behind the provider port, reading the boot file
// of the vendor its address names (`agent.js?vendor=claude`). The key is
// asked of the page, which holds the one the visitor gave.

import { anthropicProvider } from '@fwa/provider-anthropic';
import { openaiProvider } from '@fwa/provider-openai';
import { startAgent } from '../agent.ts';
import { workerScope } from '../worker-api.ts';
import { DEMO_BOOT, vendorIn } from './boot.ts';

const address = new URL(workerScope().location.href);
const vendor = vendorIn(address.search);
if (vendor === undefined) throw new Error(`the demo's agent was started without a vendor it has: ${address.search}`);
startAgent({ providers: [anthropicProvider(), openaiProvider()], boot: DEMO_BOOT[vendor], opened: () => undefined });
