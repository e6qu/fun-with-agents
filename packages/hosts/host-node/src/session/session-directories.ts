// Match the spelling on disk, including on case-insensitive filesystems.
// Otherwise two names can open independent sessions on the same store
// inside one process, where the per-process lock does not distinguish them.
import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { client } from '@fwa/codec';

function hasStore(directory: string, name: string): boolean {
  return lstatSync(join(directory, name, 'session.sqlite'), { throwIfNoEntry: false })?.isFile() === true;
}

export function hasSession(directory: string, name: string): boolean {
  return client.HOME_NAME.test(name) &&
    readdirSync(directory, { withFileTypes: true }).some((entry) => entry.name === name && entry.isDirectory()) &&
    hasStore(directory, name);
}

export function sessionNames(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && client.HOME_NAME.test(entry.name) && hasStore(directory, entry.name))
    .map((entry) => entry.name)
    .sort();
}
