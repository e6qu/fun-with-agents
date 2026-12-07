// The wire shapes of a decision service's one request (27.2): `POST
// /v1/systemone`. This is a boundary: text from another system is parsed here
// into the few values a decision uses, and nothing else of it is kept. The
// shapes are written from the service's documentation; no client library is
// involved.

import { err, ok, stateJson } from '@fwa/core';
import type { DecisionState, StateValue } from '@fwa/core';
import { fields, integer, number, oneOf, parseError, string } from '@fwa/codec';
import type { Codec } from '@fwa/codec';
import { among, isStructure } from '../improve/codecs.ts';

/** A JSON object used as a map: each name with its value, in the order written. */
export type Entries<T> = readonly (readonly [string, T])[];

export function entries<T>(item: Codec<T>): Codec<Entries<T>> {
  return {
    shape: { kind: 'Unknown' },
    read: (input, path) => {
      if (!isStructure(input)) return err(parseError(path, 'a structure', input));
      const out: (readonly [string, T])[] = [];
      for (const key of Object.keys(input)) {
        const parsed = item.read(input[key], `${path}.${key}`);
        if (!parsed.ok) return parsed;
        out.push([key, parsed.value]);
      }
      return ok(out);
    },
    encode: (value) => `{${value.map(([key, entry]) => `${JSON.stringify(key)}:${item.encode(entry)}`).join(',')}}`,
  };
}

// --- what is sent ------------------------------------------------------------------------

function isStateValue(input: unknown, depth: number): input is StateValue {
  if (depth > 64) return false;
  if (typeof input === 'string' || typeof input === 'boolean') return true;
  if (typeof input === 'number') return Number.isFinite(input);
  if (Array.isArray(input)) return input.every((item) => isStateValue(item, depth + 1));
  return isStructure(input) && Object.values(input).every((item) => isStateValue(item, depth + 1));
}

/** A state of named parts (27.2), sent as the JSON object it is. Read back where a stand-in reads what was sent. */
export const decisionState: Codec<DecisionState> = {
  shape: { kind: 'Unknown' },
  read: (input, path) => (isStructure(input) && isStateValue(input, 0) ? ok(input as DecisionState) : err(parseError(path, 'a state of named parts', input))),
  encode: (value) => stateJson(value),
};

export interface WireQuestion {
  /** `noul` is the service's name for a yes/no question; its criteria are named `true` and `false`. */
  readonly type: 'noul' | 'choice';
  readonly instructions: string;
  /** Each option's name with what it means, in words. */
  readonly criteria: Entries<string>;
}

export interface WireRequest {
  readonly model: string;
  /** System One reads structure: the state goes as the object it is, and a question names the part it is about. */
  readonly state: DecisionState;
  readonly questions: Entries<WireQuestion>;
}

const wireQuestion: Codec<WireQuestion> = fields<WireQuestion>({ type: oneOf(['noul', 'choice']), instructions: string, criteria: entries(string) });

export const wireRequest: Codec<WireRequest> = fields<WireRequest>({ model: string, state: decisionState, questions: entries(wireQuestion) });

// --- what comes back ---------------------------------------------------------------------

/**
 * One answer. Only the probabilities are read. A choice answer's `choice` and
 * `confidence` are not: servers define `confidence` differently and it is not
 * the probability of being right (27.3), so what is decided is computed here
 * from the probabilities.
 */
export type WireAnswer = { readonly kind: 'Noul'; readonly yes: number } | { readonly kind: 'Choice'; readonly probabilities: Entries<number> };

const probabilities = entries(number);

const wireAnswer: Codec<WireAnswer> = {
  shape: { kind: 'Unknown' },
  read: (input, path) => {
    if (!isStructure(input)) return err(parseError(path, 'a structure', input));
    const type = input['type'];
    if (type === 'noul') {
      const yes = number.read(input['noul'], `${path}.noul`);
      return yes.ok ? ok({ kind: 'Noul', yes: yes.value }) : yes;
    }
    if (type === 'choice') {
      const given = probabilities.read(input['probabilities'], `${path}.probabilities`);
      return given.ok ? ok({ kind: 'Choice', probabilities: given.value }) : given;
    }
    return err(parseError(`${path}.type`, '"noul" or "choice"', type));
  },
  encode: (value) =>
    value.kind === 'Noul' ? `{"type":"noul","noul":${number.encode(value.yes)}}` : `{"type":"choice","probabilities":${probabilities.encode(value.probabilities)}}`,
};

export interface WireUsage {
  readonly input_tokens: number;
  readonly output_tokens: number;
}

export interface WireResponse {
  readonly model: string;
  readonly answers: Entries<WireAnswer>;
  readonly usage: WireUsage;
}

export const wireResponse: Codec<WireResponse> = among<WireResponse>({
  model: string,
  answers: entries(wireAnswer),
  usage: among<WireUsage>({ input_tokens: integer, output_tokens: integer }),
});
