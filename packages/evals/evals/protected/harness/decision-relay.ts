// Decision requests at the harness's relays (27.2, 27.3, W3). A decision
// service is reached by one POST to one exact endpoint, which the run's own
// configuration names. The relay knows a decision request by that endpoint,
// and counts what it used from the answer, priced as the configuration prices
// the service: the agent's process says nothing that is believed.

import { JUDGE_QUESTION, TokenCount } from '@fwa/core';
import type { DecisionUsage } from '@fwa/core';
import { parseJson } from '@fwa/codec';
import { decisionEndpoint, wireRequest, wireResponse } from '@fwa/runtime';
import type { DecisionService, DecisionsConfig } from '@fwa/runtime';

function tokens(value: number): TokenCount {
  const parsed = TokenCount.parse(Math.max(0, Math.ceil(value)));
  if (!parsed.ok) throw new Error(`not a token count: ${value}`);
  return parsed.value;
}

/** The decision service a request is for, when it is one: a POST to the exact endpoint of a service the run's configuration names. */
export function decisionServiceAt(decisions: DecisionsConfig, method: string, target: string): DecisionService | undefined {
  if (decisions.kind !== 'On' || method !== 'POST') return undefined;
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:' || url.search !== '') return undefined;
  return decisions.services.find((service) => {
    const endpoint = decisionEndpoint(service);
    return endpoint.host === url.host && endpoint.path === url.pathname;
  });
}

/** What an answer of the service says it used; undefined when it does not say, in the documented form. */
export function decisionUsageIn(text: string): DecisionUsage | undefined {
  const parsed = parseJson(wireResponse, text);
  if (!parsed.ok) return undefined;
  const { input_tokens: input, output_tokens: output } = parsed.value.usage;
  if (!Number.isSafeInteger(input) || !Number.isSafeInteger(output) || input < 0 || output < 0) return undefined;
  return { inputTokens: tokens(input), outputTokens: tokens(output) };
}

/**
 * What a decision request is counted as when its answer says nothing that can
 * be read: every byte of the request as an input token, and a bound on the
 * output of each question, which is a probability or a few.
 */
export function decisionBound(sent: Uint8Array): DecisionUsage {
  const request = parseJson(wireRequest, new TextDecoder().decode(sent));
  const questions = request.ok ? request.value.questions.length : 1;
  return { inputTokens: tokens(sent.length), outputTokens: tokens(64 * Math.max(1, questions)) };
}

/** The "yes" a scripted run's stand-in gives: a judged check passes, as a scripted judge passes it; any other question is a "no". */
export const SCRIPTED_DECISION_YES = { judge: 0.97, other: 0.03 } as const;

/**
 * The stand-in decision service of a scripted run (17.2): it answers every
 * question of a well-formed request, as the configured model, and says what
 * it used, at a token for every four bytes in and eight out a question. Its
 * answers and numbers are the script's: they test the plumbing and measure
 * nothing.
 */
export function scriptedDecisionAnswer(service: DecisionService, sent: Uint8Array): { readonly status: number; readonly body: string; readonly used: DecisionUsage | undefined } {
  const request = parseJson(wireRequest, new TextDecoder().decode(sent));
  if (!request.ok) return { status: 422, body: `{"detail":"the request does not parse at ${request.error.path}"}`, used: undefined };
  if (request.value.model !== service.model) return { status: 422, body: '{"detail":"the request names another model than the service\'s"}', used: undefined };
  const answers = request.value.questions.map(([name, question]) => {
    const yes = question.instructions === JUDGE_QUESTION.instructions ? SCRIPTED_DECISION_YES.judge : SCRIPTED_DECISION_YES.other;
    return `${JSON.stringify(name)}:{"type":"noul","noul":${yes}}`;
  });
  const usage = { input_tokens: Math.ceil(sent.length / 4), output_tokens: 8 * request.value.questions.length };
  return {
    status: 200,
    body: `{"model":${JSON.stringify(service.model)},"answers":{${answers.join(',')}},"usage":${JSON.stringify(usage)}}`,
    used: { inputTokens: tokens(usage.input_tokens), outputTokens: tokens(usage.output_tokens) },
  };
}
