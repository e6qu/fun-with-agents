// Imported first by the Deno entry points that load the vendors' SDKs. Both SDKs
// read a few dozen environment variables of their own when a client is made
// (ANTHROPIC_LOG, OPENAI_ORG_ID and the like), and on Deno reading one this
// process was not granted throws, so no model call could be made. Here a
// variable the launcher did not grant reads as unset, as it would in an
// environment holding only what the configuration names: the SDKs fall back to
// their defaults and the adapters' explicit options, and nothing the launcher did
// not grant reaches them.

import { deno } from '../hosts/deno-api.ts';

const api = deno();
const read = api.env.get.bind(api.env);
api.env.get = (name: string): string | undefined => (api.permissions.querySync({ name: 'env', variable: name }).state === 'granted' ? read(name) : undefined);
