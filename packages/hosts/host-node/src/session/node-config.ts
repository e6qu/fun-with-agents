// The session's configuration as this host reads it: with the hooks file it
// names, when it names one (26.4). The file is read here, once, at start; the
// browser, Workers and Wasmtime builds have no host files and refuse one. This
// module reads the host's disk, so it is kept out of what a browser bundles.

import { readFileSync } from 'node:fs';
import { err, ok } from '@fwa/core';
import { parseJson } from '@fwa/codec';
import { configCodec, describeConfigError, parseConfigWith } from '@fwa/runtime';
import type { Config, HooksFileReader } from '@fwa/runtime';
import { RUN_TIME_PROFILE, hostToolRegistry } from './assemble-session.ts';

/** Reads the hooks file whole. A file that cannot be read stops the start; it is never taken as empty. */
export const readHooksFile: HooksFileReader = (path) => {
  try {
    return ok(readFileSync(path, 'utf8'));
  } catch (cause) {
    return err(`hooksFile ${path} cannot be read: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
};

/** As `parseSessionConfig`, with the hooks file read from this host's disk. */
export type EgressConfiguration = Pick<Config, 'egress' | 'secrets'>;
export type ConfigureEgress = (settings: EgressConfiguration) => EgressConfiguration;

export function parseNodeSessionConfig(configText: string, configure?: ConfigureEgress): Config {
  if (configure) {
    // Only host code supplies the callback. Decode its result again and
    // run every cross-check, including role and binding overlap checks.
    const decoded = parseJson(configCodec, configText);
    if (!decoded.ok) throw new Error(describeConfigError({ kind: 'Parse', error: decoded.error }));
    const { egress, secrets } = configure({ egress: decoded.value.egress, secrets: decoded.value.secrets });
    configText = configCodec.encode({ ...decoded.value, egress, secrets });
  }
  const parsed = parseConfigWith(configText, hostToolRegistry(RUN_TIME_PROFILE).descriptors, readHooksFile);
  if (!parsed.ok) throw new Error(describeConfigError(parsed.error));
  return parsed.value;
}
