// Redaction of secret values (design 24.3, E7).
//
// Scanning is left to right; at each position the longest pattern wins and its
// bytes are replaced by `[REDACTED:<secret id>]`. Matches do not overlap.
//
// The streaming redactor is a state machine whose states are values: `push`
// returns the output for a chunk together with the next state and changes
// nothing. It holds back only the tail of the data that is the beginning of a
// pattern, which is never more than (longest pattern - 1) bytes, so data that
// cannot be part of a secret passes through with no delay. Any split of the
// same bytes into chunks gives the same output as `redactBytes`.

import { concatBytes, utf8Decode, utf8Encode } from '@fwa/core';
import type { SecretId } from '@fwa/core';
import { compileSecretPatterns, findSecretInText, probe } from './patterns.ts';
import type { SecretPatterns, SecretValue } from './patterns.ts';

export function redactionLabel(id: SecretId): string {
  return `[REDACTED:${id}]`;
}

export interface RedactedBytes {
  readonly bytes: Uint8Array;
  readonly redactions: number;
}

export interface RedactedText {
  readonly text: string;
  readonly redactions: number;
}

interface Scan {
  readonly output: Uint8Array;
  /** The undecided tail, to be scanned again with the next chunk. */
  readonly held: Uint8Array;
  readonly redactions: number;
}

const EMPTY = new Uint8Array(0);

function scan(patterns: SecretPatterns, data: Uint8Array, final: boolean): Scan {
  if (patterns.longest === 0) return { output: data.slice(), held: EMPTY, redactions: 0 };
  const pieces: Uint8Array[] = [];
  let redactions = 0;
  let copiedTo = 0;
  let at = 0;
  while (at < data.length) {
    const found = probe(patterns, data, at, final);
    if (found.kind === 'NoMatch') {
      at += 1;
      continue;
    }
    if (found.kind === 'NeedMore') break;
    pieces.push(data.subarray(copiedTo, at), utf8Encode(redactionLabel(found.pattern.id)));
    redactions += 1;
    at += found.pattern.bytes.length;
    copiedTo = at;
  }
  pieces.push(data.subarray(copiedTo, at));
  return { output: concatBytes(pieces), held: data.slice(at), redactions };
}

export function redactBytesWith(patterns: SecretPatterns, bytes: Uint8Array): RedactedBytes {
  const result = scan(patterns, bytes, true);
  return { bytes: result.output, redactions: result.redactions };
}

/** Replaces every occurrence of a secret value, in any of its pattern forms. */
export function redactBytes(bytes: Uint8Array, secrets: readonly SecretValue[]): RedactedBytes {
  return redactBytesWith(compileSecretPatterns(secrets), bytes);
}

export function redactTextWith(patterns: SecretPatterns, text: string): RedactedText {
  if (patterns.longest === 0) return { text, redactions: 0 };
  const result = scan(patterns, utf8Encode(text), true);
  if (result.redactions === 0) return { text, redactions: 0 };
  const decoded = utf8Decode(result.output);
  // Patterns and labels are whole UTF-8 sequences, so the output is UTF-8.
  if (decoded.kind === 'NotUtf8') throw new Error('redaction produced malformed UTF-8');
  return { text: decoded.text, redactions: result.redactions };
}

export function redactText(text: string, secrets: readonly SecretValue[]): RedactedText {
  return redactTextWith(compileSecretPatterns(secrets), text);
}

/**
 * Redacts text taken from a URL. If a value is still recognisable after
 * redaction once the text is percent-decoded, the whole text is replaced.
 */
export function redactUrlTextWith(patterns: SecretPatterns, text: string): RedactedText {
  const redacted = redactTextWith(patterns, text);
  const hidden = findSecretInText(patterns, redacted.text);
  if (hidden.kind === 'None') return redacted;
  return { text: redactionLabel(hidden.value), redactions: redacted.redactions + 1 };
}

export interface RedactorStep {
  readonly output: Uint8Array;
  /** Redactions made in this step alone. */
  readonly redactions: number;
  readonly next: Redactor;
}

export interface RedactorEnd {
  readonly output: Uint8Array;
  readonly redactions: number;
}

/** One state of the streaming redactor. Using a state twice is allowed and gives the same answer. */
export interface Redactor {
  /** Bytes held back so far: always fewer than the longest pattern. */
  readonly held: number;
  readonly push: (chunk: Uint8Array) => RedactorStep;
  readonly end: () => RedactorEnd;
}

function redactorState(patterns: SecretPatterns, held: Uint8Array): Redactor {
  return {
    held: held.length,
    push: (chunk) => {
      const result = scan(patterns, held.length === 0 ? chunk : concatBytes([held, chunk]), false);
      return { output: result.output, redactions: result.redactions, next: redactorState(patterns, result.held) };
    },
    end: () => {
      const result = scan(patterns, held, true);
      return { output: result.output, redactions: result.redactions };
    },
  };
}

export function createRedactorWith(patterns: SecretPatterns): Redactor {
  return redactorState(patterns, EMPTY);
}

export function createRedactor(secrets: readonly SecretValue[]): Redactor {
  return createRedactorWith(compileSecretPatterns(secrets));
}
