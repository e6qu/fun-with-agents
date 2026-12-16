// A local session owns a small, keyless model reference. A fork needs the
// same reference even when the server is offline or the catalog has changed.
import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, linkSync, lstatSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseJson, wire } from '@fwa/codec';
import { isLocalSource } from '@fwa/core';
import type { ModelRef } from '@fwa/core';

const FILE = 'local-model.json';

export function parseSelection(text: string): ModelRef {
  const parsed = parseJson(wire.modelRef, text);
  if (!parsed.ok || !isLocalSource(parsed.value.provider)) throw new Error('Invalid local model selection');
  return parsed.value;
}

export function readSelection(directory: string): ModelRef | undefined {
  const parent = lstatSync(directory, { throwIfNoEntry: false });
  if (!parent) return undefined;
  if (!parent.isDirectory()) throw new Error(`${directory} is not a session directory`);
  const file = join(directory, FILE);
  const entry = lstatSync(file, { throwIfNoEntry: false });
  if (!entry) return undefined;
  if (!entry.isFile()) throw new Error('Invalid local model selection file');
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 16384) throw new Error('Invalid local model selection file');
    return parseSelection(readFileSync(fd, 'utf8'));
  } finally {
    closeSync(fd);
  }
}

// Publish only a complete file. If two processes start the same session,
// neither may replace the other's choice.
export function saveSelection(directory: string, model: ModelRef): void {
  const temporary = join(directory, `.${FILE}.${randomUUID()}`);
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    writeFileSync(fd, wire.modelRef.encode(model) + '\n', { flush: true });
    linkSync(temporary, join(directory, FILE));
  } finally {
    closeSync(fd);
    unlinkSync(temporary);
  }
}
