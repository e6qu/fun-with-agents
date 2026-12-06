// What every decision adapter does the same way (27.2): one request through
// the egress proxy as the service's role, at the service's one endpoint, and
// the checks an answer goes through whatever format it came in. The key is
// attached by the proxy; no value of it is ever in this module.

import { Probability, TokenCount, choiceAnswer, err, jsonPayload, ok, utf8Decode } from '@fwa/core';
import type { DecisionAnswer, DecisionFailure, DecisionRequest, DecisionUsage, NamedAnswer, NamedQuestion, OptionProbability, Result } from '@fwa/core';
import { parseJson } from '@fwa/codec';
import type { Codec } from '@fwa/codec';
import { describeDenial } from '@fwa/egress';
import type { EgressProxy } from '@fwa/egress';
import type { DecisionCallContext } from '@fwa/ports';
import { decisionEndpoint } from '../config/decisions-config.ts';
import type { DecisionService } from '../config/decisions-config.ts';
import type { Entries, WireAnswer } from './wire.ts';

/** How much of an error answer is kept. It is text from outside: it is recorded, never acted on. */
export const DETAIL_CHARACTERS = 300;

export interface Header {
  readonly name: string;
  readonly value: string;
}

export function malformed(detail: string): Result<never, DecisionFailure> {
  return err({ kind: 'Malformed', detail });
}

/** A request names each question once: the answers are matched to the questions by name. */
export function checkNames(request: DecisionRequest): void {
  const names = request.questions.map((question) => question.name);
  if (new Set(names).size !== names.length) throw new Error('a decision request names a question twice');
}

/**
 * Sends one request and gives back the text of a success. Everything else is a
 * failure with its reason: a denial, a transport failure, a status, an answer
 * that is not text.
 */
export async function exchange(egress: EgressProxy, service: DecisionService, context: DecisionCallContext, headers: readonly Header[], body: string): Promise<Result<string, DecisionFailure>> {
  const endpoint = decisionEndpoint(service);
  const outcome = await egress.request(
    {
      caller: { kind: 'Decision', effect: context.effect },
      role: service.role,
      method: 'POST',
      url: { host: endpoint.host, path: endpoint.path, query: '' },
      headers: [{ name: 'content-type', value: 'application/json' }, { name: 'accept', value: 'application/json' }, ...headers],
      body: { kind: 'Body', payload: jsonPayload(body) },
    },
    context.signal,
  );
  for (const record of outcome.records) context.record(record);
  if (outcome.kind === 'Denied') return err({ kind: 'Denied', detail: describeDenial(outcome.denial) });
  if (outcome.kind === 'TransportFailed') return err({ kind: 'Transport', detail: outcome.detail });
  const decoded = utf8Decode(outcome.response.body.bytes);
  const text = decoded.kind === 'Text' ? decoded.text : '';
  const status = outcome.response.status;
  if (status !== 200) return err({ kind: 'Status', status, detail: text.slice(0, DETAIL_CHARACTERS) });
  if (decoded.kind !== 'Text') return malformed('it is not text');
  return ok(text);
}

export function parsed<T>(codec: Codec<T>, text: string, what = 'it'): Result<T, DecisionFailure> {
  const value = parseJson(codec, text);
  return value.ok ? value : malformed(`${what} does not parse at ${value.error.path}: expected ${value.error.expected}, found ${value.error.found}`);
}

/** An alias that moved is a silent change of model: the answer of another model is not the answer asked for. */
export function sameModel(service: DecisionService, answered: string): Result<void, DecisionFailure> {
  return answered === service.model ? ok(undefined) : err({ kind: 'WrongModel', asked: service.model, answered: answered.slice(0, DETAIL_CHARACTERS) });
}

export function usageOf(input: number, output: number): Result<DecisionUsage, DecisionFailure> {
  const inputTokens = TokenCount.parse(input);
  const outputTokens = TokenCount.parse(output);
  return inputTokens.ok && outputTokens.ok ? ok({ inputTokens: inputTokens.value, outputTokens: outputTokens.value }) : malformed('its usage is not a count of tokens');
}

/** Checks one answer against its question: the same kind, every probability in range, exactly the options asked. */
function answerTo(named: NamedQuestion, given: WireAnswer): Result<DecisionAnswer, DecisionFailure> {
  const question = named.question;
  if (question.kind === 'YesNo') {
    if (given.kind !== 'Noul') return malformed(`"${named.name}" was a yes/no question and the answer is of another type`);
    const yes = Probability.parse(given.yes);
    return yes.ok ? ok({ kind: 'YesNo', yes: yes.value }) : malformed(`the answer to "${named.name}" is ${given.yes}, which is not a probability`);
  }
  if (given.kind !== 'Choice') return malformed(`"${named.name}" was a choice question and the answer is of another type`);
  const probabilities: OptionProbability[] = [];
  for (const [option, value] of given.probabilities) {
    const probability = Probability.parse(value);
    if (!probability.ok) return malformed(`the answer to "${named.name}" gives ${value} for "${option}", which is not a probability`);
    probabilities.push({ option, probability: probability.value });
  }
  const answer = choiceAnswer(question.options, probabilities);
  return answer.ok ? answer : malformed(`the answer to "${named.name}" does not name exactly the options asked: ${answer.error}`);
}

/** Every question answered once, nothing answered that was not asked, each answer of its question's kind. */
export function answersTo(questions: readonly NamedQuestion[], given: Entries<WireAnswer>): Result<readonly NamedAnswer[], DecisionFailure> {
  for (const [name] of given) {
    if (!questions.some((question) => question.name === name)) return malformed(`it answers "${name}", which was not asked`);
    if (given.filter(([other]) => other === name).length > 1) return malformed(`it answers "${name}" twice`);
  }
  const answers: NamedAnswer[] = [];
  for (const named of questions) {
    const found = given.find(([name]) => name === named.name);
    if (found === undefined) return malformed(`it has no answer to "${named.name}"`);
    const answer = answerTo(named, found[1]);
    if (!answer.ok) return answer;
    answers.push({ name: named.name, answer: answer.value });
  }
  return ok(answers);
}
