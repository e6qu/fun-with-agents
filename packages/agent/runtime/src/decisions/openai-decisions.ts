// OpenAI's Decisions API as a decision service (27.2): `POST /v1/decisions`,
// one request for the questions about one state. It is a decision model of
// the same kind as System One: it gives probabilities, not text. A yes/no
// question is sent as a `predicate`, whose instructions say what "yes" and
// "no" mean, and its probability is the yes. It is not sent as a choice
// between `true` and `false`: a choice's probabilities are pushed toward its
// likeliest option and move when the options are reordered, where a
// predicate's are not, which matters to a question decided by thresholds
// (27.2). A choice question is a `choice`. Only the probabilities are read:
// a choice answer's `choice` and `confidence` are not (27.3). A question the
// model declines is a refusal of that question alone: the others' answers
// stand, and a refusal is not a no.
//
// The state goes as the structure it is, an `input_json` part of a user
// message, so that its parts are data and a question can name the one it is
// about. The service caches requests that begin alike; `prompt_cache_key`
// keeps a session's requests together, and the tokens read from the cache
// and written to it are priced at their own rates.
//
// No vendor library is used (D48): it would open its own connection where the
// egress proxy must be the only way out.

import { err, ok } from '@fwa/core';
import type { DecisionFailure, DecisionQuestion, DecisionReply, DecisionState, NamedQuestion, NamedRefusal, Option, Result } from '@fwa/core';
import { boolean, fields, integer, list, number, oneOf, optional, parseError, string } from '@fwa/codec';
import type { Codec } from '@fwa/codec';
import type { EgressProxy } from '@fwa/egress';
import type { Decisions } from '@fwa/ports';
import type { DecisionService } from '../config/decisions-config.ts';
import { among, isStructure } from '../improve/codecs.ts';
import { answersTo, checkNames, exchange, malformed, parsed, replyOf, sameModel, usageOf } from './exchange.ts';
import { decisionState } from './wire.ts';
import type { WireAnswer } from './wire.ts';

// --- what is sent ------------------------------------------------------------------------

type ChoiceValue = { readonly kind: 'Text'; readonly text: string } | { readonly kind: 'Truth'; readonly truth: boolean };

const choiceValue: Codec<ChoiceValue> = {
  shape: { kind: 'Unknown' },
  read: (input, path) => {
    if (typeof input === 'boolean') return ok({ kind: 'Truth', truth: input });
    if (typeof input === 'string') return ok({ kind: 'Text', text: input });
    return err(parseError(path, 'a string or a boolean', input));
  },
  encode: (value) => (value.kind === 'Truth' ? boolean.encode(value.truth) : string.encode(value.text)),
};

interface OpenAIChoice {
  readonly value: ChoiceValue;
  readonly description: string;
}

type OpenAIQuestion =
  | { readonly type: 'predicate'; readonly name: string; readonly instructions: string }
  | { readonly type: 'choice'; readonly name: string; readonly instructions: string; readonly choices: readonly OpenAIChoice[] };

const predicateQuestion = fields<OpenAIQuestion & { readonly type: 'predicate' }>({ type: oneOf(['predicate']), name: string, instructions: string });
const choiceQuestion = fields<OpenAIQuestion & { readonly type: 'choice' }>({
  type: oneOf(['choice']),
  name: string,
  instructions: string,
  choices: list(fields<OpenAIChoice>({ value: choiceValue, description: string })),
});

const openAIQuestion: Codec<OpenAIQuestion> = {
  shape: { kind: 'Unknown' },
  read: (input, path) => {
    if (!isStructure(input)) return err(parseError(path, 'a structure', input));
    if (input['type'] === 'predicate') return predicateQuestion.read(input, path);
    if (input['type'] === 'choice') return choiceQuestion.read(input, path);
    return err(parseError(`${path}.type`, '"predicate" or "choice"', input['type']));
  },
  encode: (value) => (value.type === 'predicate' ? predicateQuestion.encode(value) : choiceQuestion.encode(value)),
};

/** The state, as structured data: the one part of the one user message the request holds. */
interface OpenAIStatePart {
  readonly type: 'input_json';
  readonly data: DecisionState;
}

interface OpenAIInputMessage {
  readonly role: 'user';
  readonly content: readonly OpenAIStatePart[];
}

const openAIInputMessage = fields<OpenAIInputMessage>({ role: oneOf(['user']), content: list(fields<OpenAIStatePart>({ type: oneOf(['input_json']), data: decisionState })) });

export interface OpenAIDecisionRequest {
  readonly model: string;
  readonly input: readonly OpenAIInputMessage[];
  readonly questions: readonly OpenAIQuestion[];
  readonly prompt_cache_key: Option<string>;
}

export const openAIDecisionRequest: Codec<OpenAIDecisionRequest> = fields<OpenAIDecisionRequest>({
  model: string,
  input: list(openAIInputMessage),
  questions: list(openAIQuestion),
  prompt_cache_key: optional(string),
});

/** The input of a request: the state as one `input_json` part. */
export function openAIInput(state: DecisionState): readonly OpenAIInputMessage[] {
  return [{ role: 'user', content: [{ type: 'input_json', data: state }] }];
}

/** The service takes a cache key of at most 64 characters. */
const CACHE_KEY_CHARACTERS = 64;

/**
 * A yes/no question's instructions as a predicate: a predicate has no choices
 * to describe, so what "yes" and "no" mean is said in the instructions, and
 * the probability asked for is that of the yes.
 */
export function predicateInstructions(question: { readonly instructions: string; readonly yes: string; readonly no: string }): string {
  return `${question.instructions}\n\nThe statement to judge is true when: ${question.yes}\nIt is false when: ${question.no}`;
}

function toOpenAI(named: NamedQuestion): OpenAIQuestion {
  const question: DecisionQuestion = named.question;
  if (question.kind === 'YesNo') return { type: 'predicate', name: named.name, instructions: predicateInstructions(question) };
  return { type: 'choice', name: named.name, instructions: question.instructions, choices: question.options.map((option) => ({ value: { kind: 'Text', text: option.name }, description: option.description })) };
}

// --- what comes back ---------------------------------------------------------------------

interface ValueProbability {
  readonly value: ChoiceValue;
  readonly probability: number;
}

/** One answer: its question's name and its probability or probabilities, or that it was refused. A `score` answer is to a question never asked here. */
export type OpenAIAnswer =
  | { readonly kind: 'Predicate'; readonly name: string; readonly probability: number }
  | { readonly kind: 'Choice'; readonly name: string; readonly probabilities: readonly ValueProbability[] }
  | { readonly kind: 'Refusal'; readonly name: string };

const valueProbabilities = list(among<ValueProbability>({ value: choiceValue, probability: number }));

const openAIAnswer: Codec<OpenAIAnswer> = {
  shape: { kind: 'Unknown' },
  read: (input, path) => {
    if (!isStructure(input)) return err(parseError(path, 'a structure', input));
    const name = string.read(input['name'], `${path}.name`);
    if (!name.ok) return name;
    const type = input['type'];
    if (type === 'refusal') return ok({ kind: 'Refusal', name: name.value });
    if (type === 'predicate') {
      const probability = number.read(input['probability'], `${path}.probability`);
      return probability.ok ? ok({ kind: 'Predicate', name: name.value, probability: probability.value }) : probability;
    }
    if (type !== 'choice') return err(parseError(`${path}.type`, '"predicate", "choice" or "refusal"', type));
    const probabilities = valueProbabilities.read(input['probabilities'], `${path}.probabilities`);
    return probabilities.ok ? ok({ kind: 'Choice', name: name.value, probabilities: probabilities.value }) : probabilities;
  },
  encode: (value) => {
    switch (value.kind) {
      case 'Refusal':
        return `{"type":"refusal","name":${string.encode(value.name)}}`;
      case 'Predicate':
        return `{"type":"predicate","name":${string.encode(value.name)},"probability":${number.encode(value.probability)}}`;
      case 'Choice':
        return `{"type":"choice","name":${string.encode(value.name)},"probabilities":${valueProbabilities.encode(value.probabilities)}}`;
    }
  },
};

/** Of the input tokens, those read from the cache and those written to it; both are counted in `input_tokens`. */
interface OpenAIInputDetails {
  readonly cached_tokens: Option<number>;
  readonly cache_write_tokens: Option<number>;
}

export interface OpenAIDecisionUsage {
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly input_tokens_details: Option<OpenAIInputDetails>;
}

export interface OpenAIDecisionResponse {
  readonly model: string;
  readonly answers: readonly OpenAIAnswer[];
  readonly usage: OpenAIDecisionUsage;
}

export const openAIDecisionResponse: Codec<OpenAIDecisionResponse> = among<OpenAIDecisionResponse>({
  model: string,
  answers: list(openAIAnswer),
  usage: among<OpenAIDecisionUsage>({
    input_tokens: integer,
    output_tokens: integer,
    input_tokens_details: optional(among<OpenAIInputDetails>({ cached_tokens: optional(integer), cache_write_tokens: optional(integer) })),
  }),
});

/** The tokens read from the cache and written to it, as the usage reports them: none where it says nothing. */
export function openAICache(usage: OpenAIDecisionUsage): { readonly cached: number; readonly written: number } {
  const details = usage.input_tokens_details;
  if (details.kind === 'None') return { cached: 0, written: 0 };
  const count = (value: Option<number>): number => (value.kind === 'Some' ? value.value : 0);
  return { cached: count(details.value.cached_tokens), written: count(details.value.cache_write_tokens) };
}

/**
 * One answer, as the answer to the question it names: a yes/no question is
 * answered by a predicate, a choice question by a choice. An answer of the
 * other type is malformed; an answer to a question not asked is refused by
 * `answersTo`.
 */
function wireAnswer(questions: readonly NamedQuestion[], answer: OpenAIAnswer & { readonly kind: 'Predicate' | 'Choice' }): Result<WireAnswer, DecisionFailure> {
  const named = questions.find((question) => question.name === answer.name);
  if (named !== undefined && named.question.kind === 'YesNo') {
    if (answer.kind !== 'Predicate') return malformed(`the answer to "${answer.name}" is a choice, and the question was a predicate`);
    return ok({ kind: 'Noul', yes: answer.probability });
  }
  if (answer.kind !== 'Choice') {
    if (named === undefined) return ok({ kind: 'Noul', yes: answer.probability });
    return malformed(`the answer to "${answer.name}" is a predicate, and the question was a choice`);
  }
  const probabilities: (readonly [string, number])[] = [];
  for (const entry of answer.probabilities) {
    if (entry.value.kind !== 'Text') return malformed(`the answer to "${answer.name}" gives a probability for ${entry.value.truth}, which was not an option`);
    probabilities.push([entry.value.text, entry.probability]);
  }
  return ok({ kind: 'Choice', probabilities });
}

export function openAIDecisions(egress: EgressProxy, service: DecisionService): Decisions {
  return {
    ask: async (request, context): Promise<Result<DecisionReply, DecisionFailure>> => {
      checkNames(request);
      const cacheKey = request.cacheKey.kind === 'Some' ? { kind: 'Some' as const, value: request.cacheKey.value.slice(0, CACHE_KEY_CHARACTERS) } : request.cacheKey;
      const body = openAIDecisionRequest.encode({ model: service.model, input: openAIInput(request.state), questions: request.questions.map(toOpenAI), prompt_cache_key: cacheKey });
      const text = await exchange(egress, service, context, [], body);
      if (!text.ok) return text;
      const answer = parsed(openAIDecisionResponse, text.value);
      if (!answer.ok) return answer;
      const model = sameModel(service, answer.value.model);
      if (!model.ok) return model;
      // A question declined is that question's refusal; the others' answers stand (27.2).
      const refused: NamedRefusal[] = answer.value.answers.filter((given) => given.kind === 'Refusal').map((given) => ({ name: given.name, detail: `it declined to answer ${JSON.stringify(given.name)}` }));
      const given: (readonly [string, WireAnswer])[] = [];
      for (const one of answer.value.answers) {
        if (one.kind === 'Refusal') continue;
        const converted = wireAnswer(request.questions, one);
        if (!converted.ok) return converted;
        given.push([one.name, converted.value]);
      }
      const answers = answersTo(request.questions, given, refused);
      if (!answers.ok) return answers;
      const usage = usageOf(answer.value.usage.input_tokens, answer.value.usage.output_tokens, openAICache(answer.value.usage));
      return usage.ok ? ok(replyOf(answers.value, usage.value)) : usage;
    },
  };
}
