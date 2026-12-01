// The decision service's adapter (27.2): one question-and-answer exchange is
// one HTTPS request, `POST /v1/systemone`, made through the egress proxy as
// the role the configuration names. The key is attached by the proxy; no value
// of it is ever in this module. Nothing is repeated here and nothing is
// decided here: what comes back is checked against what was asked and handed
// on, or refused with the reason.
//
// No vendor library is used. The format is one request, open servers speak it
// too, and a library would open its own connection where the proxy must be the
// only way out (D48).

import { Probability, TokenCount, choiceAnswer, err, jsonPayload, ok, utf8Decode } from '@fwa/core';
import type { DecisionAnswer, DecisionFailure, DecisionQuestion, DecisionReply, NamedAnswer, NamedQuestion, OptionProbability, Result } from '@fwa/core';
import { parseJson } from '@fwa/codec';
import { describeDenial } from '@fwa/egress';
import type { EgressProxy } from '@fwa/egress';
import { decisionEndpoint } from '../config/decisions-config.ts';
import type { DecisionService } from '../config/decisions-config.ts';
import type { Decisions } from '../ports/ports.ts';
import { wireRequest, wireResponse } from './wire.ts';
import type { Entries, WireAnswer, WireQuestion } from './wire.ts';

/** How much of an error answer is kept. It is text from outside: it is recorded, never acted on. */
const DETAIL_CHARACTERS = 300;

function toWire(question: DecisionQuestion): WireQuestion {
  if (question.kind === 'YesNo') {
    return { type: 'noul', instructions: question.instructions, criteria: [['true', question.yes], ['false', question.no]] };
  }
  return { type: 'choice', instructions: question.instructions, criteria: question.options.map((option) => [option.name, option.description]) };
}

function malformed(detail: string): Result<never, DecisionFailure> {
  return err({ kind: 'Malformed', detail });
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

function answersTo(questions: readonly NamedQuestion[], given: Entries<WireAnswer>): Result<readonly NamedAnswer[], DecisionFailure> {
  for (const [name] of given) {
    if (!questions.some((question) => question.name === name)) return malformed(`it answers "${name}", which was not asked`);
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

export function systemOneDecisions(egress: EgressProxy, service: DecisionService): Decisions {
  const endpoint = decisionEndpoint(service);
  return {
    ask: async (request, context): Promise<Result<DecisionReply, DecisionFailure>> => {
      const names = request.questions.map((question) => question.name);
      if (new Set(names).size !== names.length) throw new Error('a decision request names a question twice');
      const body = wireRequest.encode({
        model: service.model,
        state: request.state,
        questions: request.questions.map((named) => [named.name, toWire(named.question)]),
      });
      const outcome = await egress.request(
        {
          caller: { kind: 'Decision', effect: context.effect },
          role: service.role,
          method: 'POST',
          url: { host: endpoint.host, path: endpoint.path, query: '' },
          headers: [
            { name: 'content-type', value: 'application/json' },
            { name: 'accept', value: 'application/json' },
          ],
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
      const parsed = parseJson(wireResponse, text);
      if (!parsed.ok) return malformed(`it does not parse at ${parsed.error.path}: expected ${parsed.error.expected}, found ${parsed.error.found}`);
      // An alias that moved is a silent change of model: the answer of another model is not the answer asked for.
      if (parsed.value.model !== service.model) return err({ kind: 'WrongModel', asked: service.model, answered: parsed.value.model.slice(0, DETAIL_CHARACTERS) });
      const answers = answersTo(request.questions, parsed.value.answers);
      if (!answers.ok) return answers;
      const inputTokens = TokenCount.parse(parsed.value.usage.input_tokens);
      const outputTokens = TokenCount.parse(parsed.value.usage.output_tokens);
      if (!inputTokens.ok || !outputTokens.ok) return malformed('its usage is not a count of tokens');
      return ok({ answers: answers.value, usage: { inputTokens: inputTokens.value, outputTokens: outputTokens.value } });
    },
  };
}
