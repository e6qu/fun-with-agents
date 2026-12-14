// The agent component as it is shipped: the two vendors' SDKs behind the
// provider port (principle 2), each given the egress proxy's `fetch` and a
// placeholder for a key (E10).

import { messageProviders } from '@fwa/provider-anthropic';
import { openaiProviders } from '@fwa/provider-openai';
import { sessionExport } from './agent.ts';

export const session = sessionExport([...messageProviders(), ...openaiProviders()]);
