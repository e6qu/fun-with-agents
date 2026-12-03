// Secrets in the app origin's storage (24.4): one file each, in this origin's
// private file system. Only code on the app origin can open it; the sandbox
// origin has a private file system of its own and cannot name this one
// (section 11).
//
// With model access `local-key` the files hold the keys, and only the egress
// proxy reads them (E4). With `relay` the one file is the relay's token, which
// opens the relay and no upstream service.

import { err, ok } from '@fwa/core';
import type { SecretId } from '@fwa/core';
import type { Secrets } from '@fwa/egress';
import { SECRETS_DIRECTORY } from '../messages/messages.ts';
import { isDomError, workerScope } from './worker-api.ts';
import type { DirectoryHandle, FileHandle } from './worker-api.ts';

/** The name the relay's token is stored under. */
export const RELAY_TOKEN_NAME = 'relay-token';

function checkedName(name: string): string {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(name)) throw new Error(`a secret is stored under letters, digits, "_" and "-", not "${name}"`);
  return name;
}

async function directory(): Promise<DirectoryHandle> {
  const root = await workerScope().navigator.storage.getDirectory();
  return root.getDirectoryHandle(SECRETS_DIRECTORY, { create: true });
}

/** The stored value, or nothing when there is none. */
export async function readSecret(name: string): Promise<string | undefined> {
  const held = await directory();
  let handle: FileHandle;
  try {
    handle = await held.getFileHandle(checkedName(name), { create: false });
  } catch (cause) {
    if (isDomError(cause, 'NotFoundError')) return undefined;
    throw cause;
  }
  const value = await (await handle.getFile()).text();
  return value === '' ? undefined : value;
}

export async function writeSecret(name: string, value: string): Promise<void> {
  const held = await directory();
  const handle = await held.getFileHandle(checkedName(name), { create: true });
  const access = await handle.createSyncAccessHandle();
  try {
    const bytes = new TextEncoder().encode(value);
    access.truncate(0);
    access.write(bytes, { at: 0 });
    access.flush();
  } finally {
    access.close();
  }
}

/**
 * Secrets held in the app origin: `names` says which entry holds which
 * secret, and `value` reads an entry, from the storage or from the agent's
 * memory (`Memory`), at each `read`. Nothing is copied.
 */
export function appOriginSecrets(names: readonly { readonly id: SecretId; readonly variable: string }[], lookup: (name: string) => Promise<string | undefined>): Secrets {
  return {
    read: async (id) => {
      const entry = names.find((name) => name.id === id);
      const value = entry === undefined ? undefined : await lookup(entry.variable);
      return value === undefined ? err({ kind: 'SecretMissing', id }) : ok(value);
    },
  };
}
