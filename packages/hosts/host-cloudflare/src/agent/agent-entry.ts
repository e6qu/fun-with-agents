// The entry module of the agent's Worker as shipped: the agent object with
// the vendors' SDKs (A6, A7), and a router that sends each session's socket
// to its object and answers its address with the web client's page (21.4).
// Model calls go through the egress Worker like every other request (E10).

import { messageProviders } from '@fwa/provider-anthropic';
import { openaiProviders } from '@fwa/provider-openai';
import { agentObject, routeRequest } from './agent-object.ts';

export const Agent = agentObject(() => [...messageProviders(), ...openaiProviders()]);

export default { fetch: routeRequest };
