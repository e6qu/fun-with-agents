// Small private session files copied by sessions fork. Refuse links and special files.
import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, linkSync, lstatSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { RoleName } from '@fwa/core';

type Metadata = 'local-model.json' | 'mcp-serve-role';

export function readMetadata(directory: string, fileName: Metadata, label: string): string | undefined {
  const parent = lstatSync(directory, { throwIfNoEntry: false });
  if (!parent) return undefined;
  if (!parent.isDirectory()) throw new Error(`${directory} is not a session directory`);
  const file = join(directory, fileName);
  const entry = lstatSync(file, { throwIfNoEntry: false });
  if (!entry) return undefined;
  if (!entry.isFile()) throw new Error(`Invalid ${label} file`);
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 16384) throw new Error(`Invalid ${label} file`);
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

// Publish only a complete file. If two processes start the same session,
// neither may replace the other's choice.
export function saveMetadata(directory: string, fileName: Metadata, value: string): void {
  const temporary = join(directory, `.${fileName}.${randomUUID()}`);
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    writeFileSync(fd, value + '\n', { flush: true });
    linkSync(temporary, join(directory, fileName));
  } finally {
    closeSync(fd);
    unlinkSync(temporary);
  }
}

export function readServedRole(directory: string): RoleName | undefined {
  const text = readMetadata(directory, 'mcp-serve-role', 'MCP role');
  if (text === undefined) return undefined;
  const parsed = RoleName.parse(text.replace(/\r?\n$/, ''));
  if (!parsed.ok) throw new Error('Invalid MCP role file');
  return parsed.value;
}
