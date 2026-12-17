// A local session owns a small, keyless model reference. A fork needs the
// same reference even when the server is offline or the catalog has changed.
import { readMetadata, saveMetadata } from './session-metadata.ts';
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
  const text = readMetadata(directory, FILE, 'local model selection');
  return text === undefined ? undefined : parseSelection(text);
}

export function saveSelection(directory: string, model: ModelRef): void {
  saveMetadata(directory, FILE, wire.modelRef.encode(model));
}
