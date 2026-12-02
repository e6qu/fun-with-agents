// Where secret values come from (design 24.4). Only the egress proxy calls
// `read` (E4); a value never leaves this package except inside a request to a
// host its binding names.

import { err, ok } from '@fwa/core';
import type { Result, SecretId } from '@fwa/core';

export interface SecretMissing {
  readonly kind: 'SecretMissing';
  readonly id: SecretId;
}

export interface Secrets {
  readonly read: (id: SecretId) => Promise<Result<string, SecretMissing>>;
}

/**
 * Secrets held in environment variables. `names` says which variable holds
 * which secret; a secret that is not named, or whose variable is unset or
 * empty, is missing. The environment is read at each `read`, never copied.
 */
export function environmentSecrets(
  names: readonly { readonly id: SecretId; readonly variable: string }[],
  env: { readonly [name: string]: string | undefined },
): Secrets {
  return {
    read: (id) => {
      const entry = names.find((name) => name.id === id);
      const value = entry === undefined ? undefined : env[entry.variable];
      return Promise.resolve(value === undefined || value === '' ? err({ kind: 'SecretMissing', id }) : ok(value));
    },
  };
}
