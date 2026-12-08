// Imported first by the Node entry point, before any vendor SDK makes a client
// (C1.3). The adapters state every option the SDKs would otherwise read from a
// variable, but no option keeps them from reading custom headers: a header set
// in ANTHROPIC_CUSTOM_HEADERS or OPENAI_CUSTOM_HEADERS would be added to every
// model request, outside the egress bindings and unseen by `fwa policy`. These
// are removed from this process's environment, and saying so is all there is to
// it: what an agent's request carries is the configuration's to say (24).
// On Deno the launcher grants neither, and `deno-environment.ts` makes a
// variable it did not grant read as unset.

import process from 'node:process';

/** The variables the vendors' SDKs read that no option of theirs overrides. */
export const VENDOR_HEADER_VARIABLES = ['ANTHROPIC_CUSTOM_HEADERS', 'OPENAI_CUSTOM_HEADERS'] as const;

/** Removes them from `environment`; gives the names of those that were set. */
export function removeVendorHeaderVariables(environment: { [name: string]: string | undefined }): readonly string[] {
  const removed = VENDOR_HEADER_VARIABLES.filter((name) => environment[name] !== undefined);
  for (const name of removed) delete environment[name];
  return removed;
}

for (const name of removeVendorHeaderVariables(process.env)) {
  process.stderr.write(`${name} is set and is not used: the headers a model request carries are the configuration's (egress bindings)\n`);
}
