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

import { ok } from '@fwa/core';
import type { DecisionFailure, DecisionQuestion, DecisionReply, Result } from '@fwa/core';
import type { EgressProxy } from '@fwa/egress';
import type { DecisionService } from '../config/decisions-config.ts';
import type { Decisions } from '@fwa/ports';
import { answersTo, checkNames, exchange, parsed, sameModel, usageOf } from './exchange.ts';
import { wireRequest, wireResponse } from './wire.ts';
import type { WireQuestion } from './wire.ts';

function toWire(question: DecisionQuestion): WireQuestion {
  if (question.kind === 'YesNo') {
    return { type: 'noul', instructions: question.instructions, criteria: [['true', question.yes], ['false', question.no]] };
  }
  return { type: 'choice', instructions: question.instructions, criteria: question.options.map((option) => [option.name, option.description]) };
}

export function systemOneDecisions(egress: EgressProxy, service: DecisionService): Decisions {
  return {
    ask: async (request, context): Promise<Result<DecisionReply, DecisionFailure>> => {
      checkNames(request);
      const body = wireRequest.encode({
        model: service.model,
        state: request.state,
        questions: request.questions.map((named) => [named.name, toWire(named.question)]),
      });
      const text = await exchange(egress, service, context, [], body);
      if (!text.ok) return text;
      const answer = parsed(wireResponse, text.value);
      if (!answer.ok) return answer;
      const model = sameModel(service, answer.value.model);
      if (!model.ok) return model;
      const answers = answersTo(request.questions, answer.value.answers);
      if (!answers.ok) return answers;
      const usage = usageOf(answer.value.usage.input_tokens, answer.value.usage.output_tokens);
      return usage.ok ? ok({ answers: answers.value, usage: usage.value }) : usage;
    },
  };
}
