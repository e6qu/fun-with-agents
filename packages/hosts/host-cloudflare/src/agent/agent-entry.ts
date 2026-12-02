// The entry module of the agent's Worker as shipped: the agent object with
// the vendors' SDKs (A6, A7), and a router that sends each session's requests
// to its object. Model calls go through the egress Worker like every other
// request (E10).

import { anthropicProvider } from '@fwa/provider-anthropic';
import { openaiProvider } from '@fwa/provider-openai';
import { agentObject, routeToSession } from './agent-object.ts';

export const Agent = agentObject(() => [anthropicProvider(), openaiProvider()]);

export default { fetch: routeToSession };
