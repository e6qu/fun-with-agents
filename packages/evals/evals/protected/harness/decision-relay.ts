// Decision requests at the harness's relays (27.2, 27.3, W3). A decision
// service is reached by one POST to one exact endpoint, which the run's own
// configuration names. The relay knows a decision request by that endpoint,
// and counts what it used from the answer, priced as the configuration prices
// the service: the agent's process says nothing that is believed.

import { JUDGE_QUESTION, TokenCount } from '@fwa/core';
import type { DecisionUsage } from '@fwa/core';
import { parseJson } from '@fwa/codec';
import { anthropicReply, chatReply, decisionEndpoint, openAICache, openAIDecisionRequest, openAIDecisionResponse, predicateInstructions, responsesReply, wireRequest, wireResponse, zeroShotRequest } from '@fwa/runtime';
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

/** Tokens in and out; `cached` and `written`, where the service reports them, are part of `input`. */
function counted(input: number, output: number, cached = 0, written = 0): DecisionUsage | undefined {
  const counts = [input, output, cached, written];
  if (!counts.every((count) => Number.isSafeInteger(count) && count >= 0) || cached + written > input) return undefined;
  return { inputTokens: tokens(input), outputTokens: tokens(output), cachedInputTokens: tokens(cached), cacheWriteTokens: tokens(written) };
}

/** What a scripted answer used: nothing read from a cache, nothing written to one. */
function used(input: number, output: number): DecisionUsage {
  return { inputTokens: tokens(input), outputTokens: tokens(output), cachedInputTokens: tokens(0), cacheWriteTokens: tokens(0) };
}

/**
 * What an answer of the service says it used, in the format the service
 * speaks; undefined when it does not say, in the documented form. A zero-shot
 * classifier counts no tokens: it is priced by the answer.
 */
export function decisionUsageIn(service: DecisionService, text: string): DecisionUsage | undefined {
  switch (service.api) {
    case 'SystemOne': {
      const parsed = parseJson(wireResponse, text);
      return parsed.ok ? counted(parsed.value.usage.input_tokens, parsed.value.usage.output_tokens) : undefined;
    }
    case 'OpenAIDecisions': {
      const parsed = parseJson(openAIDecisionResponse, text);
      if (!parsed.ok) return undefined;
      const cache = openAICache(parsed.value.usage);
      return counted(parsed.value.usage.input_tokens, parsed.value.usage.output_tokens, cache.cached, cache.written);
    }
    case 'ZeroShotClassification':
      return counted(0, 0);
    case 'AnthropicMessages':
    case 'OpenAIResponses':
    case 'ChatCompletions': {
      const parsed = parseJson(service.api === 'AnthropicMessages' ? anthropicReply : service.api === 'OpenAIResponses' ? responsesReply : chatReply, text);
      return parsed.ok ? counted(parsed.value.inputTokens, parsed.value.outputTokens, parsed.value.cachedTokens) : undefined;
    }
  }
}

/**
 * What a decision request is counted as when its answer says nothing that can
 * be read: every byte of the request as an input token, and a bound on the
 * output of each question, which is a probability or a few.
 */
export function decisionBound(sent: Uint8Array): DecisionUsage {
  const request = parseJson(wireRequest, new TextDecoder().decode(sent));
  const questions = request.ok ? request.value.questions.length : 1;
  return used(sent.length, 64 * Math.max(1, questions));
}

/** The "yes" a scripted run's stand-in gives: a judged check passes, as a scripted judge passes it; any other question is a "no". */
export const SCRIPTED_DECISION_YES = { judge: 0.97, other: 0.03 } as const;

type Answered = { readonly status: number; readonly body: string; readonly used: DecisionUsage | undefined };

function refused(detail: string): Answered {
  return { status: 422, body: JSON.stringify({ detail }), used: undefined };
}

function yesFor(judged: boolean): number {
  return judged ? SCRIPTED_DECISION_YES.judge : SCRIPTED_DECISION_YES.other;
}

/** A token for every four bytes in, and eight out a question. */
function scriptedUsage(sent: Uint8Array, questions: number): { readonly input: number; readonly output: number } {
  return { input: Math.ceil(sent.length / 4), output: 8 * questions };
}

/** The structure of a JSON text, or undefined: the bodies of the language-model formats are read as they are, not through a codec of their own. */
function structureOf(text: string): { readonly [key: string]: unknown } | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as { readonly [key: string]: unknown }) : undefined;
  } catch {
    return undefined;
  }
}

function at(value: unknown, ...path: readonly (string | number)[]): unknown {
  let here = value;
  for (const step of path) {
    if (typeof here !== 'object' || here === null) return undefined;
    here = (here as { readonly [key: string]: unknown })[String(step)];
  }
  return here;
}

/** A language model asked in the decision schema (27.2): it answers each property of the schema, a probability for a number and an even split for an object of options. */
function structuredAnswer(service: DecisionService, sent: Uint8Array): Answered {
  const request = structureOf(new TextDecoder().decode(sent));
  if (request === undefined) return refused('the request is not a JSON object');
  if (request['model'] !== service.model) return refused("the request names another model than the service's");
  const api = service.api;
  const instructions = api === 'AnthropicMessages' ? at(request, 'system') : api === 'OpenAIResponses' ? at(request, 'instructions') : at(request, 'messages', 0, 'content');
  const schema = api === 'AnthropicMessages' ? at(request, 'output_config', 'format', 'schema') : api === 'OpenAIResponses' ? at(request, 'text', 'format', 'schema') : at(request, 'response_format', 'json_schema', 'schema');
  const properties = at(schema, 'properties');
  if (typeof instructions !== 'string' || typeof properties !== 'object' || properties === null) return refused('the request has no instructions or no schema');
  const answer: { [name: string]: unknown } = {};
  for (const [name, property] of Object.entries(properties)) {
    if (at(property, 'type') === 'number') {
      const line = instructions.split('\n').find((text) => text.startsWith(`Question ${JSON.stringify(name)} `)) ?? '';
      answer[name] = yesFor(line.includes(JUDGE_QUESTION.instructions));
    } else {
      const options = Object.keys((at(property, 'properties') ?? {}) as object);
      answer[name] = Object.fromEntries(options.map((option) => [option, 1 / Math.max(1, options.length)]));
    }
  }
  const written = JSON.stringify(answer);
  const usage = scriptedUsage(sent, Object.keys(answer).length);
  const spent = used(usage.input, usage.output);
  if (api === 'AnthropicMessages') {
    return { status: 200, body: JSON.stringify({ type: 'message', role: 'assistant', model: service.model, content: [{ type: 'text', text: written }], stop_reason: 'end_turn', usage: { input_tokens: usage.input, output_tokens: usage.output } }), used: spent };
  }
  if (api === 'OpenAIResponses') {
    return { status: 200, body: JSON.stringify({ object: 'response', status: 'completed', model: service.model, output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: written }] }], usage: { input_tokens: usage.input, output_tokens: usage.output } }), used: spent };
  }
  return { status: 200, body: JSON.stringify({ object: 'chat.completion', model: service.model, choices: [{ index: 0, message: { role: 'assistant', content: written }, finish_reason: 'stop' }], usage: { prompt_tokens: usage.input, completion_tokens: usage.output } }), used: spent };
}

/**
 * The stand-in decision service of a scripted run (17.2): it answers every
 * question of a well-formed request, as the configured model, in the format
 * the service speaks, and says what it used, at a token for every four bytes
 * in and eight out a question (a zero-shot classifier says nothing, and is
 * priced by the answer). Its answers and numbers are the script's: they test
 * the plumbing and measure nothing.
 */
export function scriptedDecisionAnswer(service: DecisionService, sent: Uint8Array): Answered {
  const text = new TextDecoder().decode(sent);
  switch (service.api) {
    case 'SystemOne': {
      const request = parseJson(wireRequest, text);
      if (!request.ok) return refused(`the request does not parse at ${request.error.path}`);
      if (request.value.model !== service.model) return refused("the request names another model than the service's");
      const answers = request.value.questions.map(([name, question]) =>
        question.type === 'choice'
          ? `${JSON.stringify(name)}:{"type":"choice","probabilities":${JSON.stringify(Object.fromEntries(question.criteria.map(([option]) => [option, 1 / question.criteria.length])))}}`
          : `${JSON.stringify(name)}:{"type":"noul","noul":${yesFor(question.instructions === JUDGE_QUESTION.instructions)}}`,
      );
      const usage = scriptedUsage(sent, request.value.questions.length);
      return {
        status: 200,
        body: `{"model":${JSON.stringify(service.model)},"answers":{${answers.join(',')}},"usage":{"input_tokens":${usage.input},"output_tokens":${usage.output}}}`,
        used: used(usage.input, usage.output),
      };
    }
    case 'OpenAIDecisions': {
      const request = parseJson(openAIDecisionRequest, text);
      if (!request.ok) return refused(`the request does not parse at ${request.error.path}`);
      if (request.value.model !== service.model) return refused("the request names another model than the service's");
      const answers = request.value.questions.map((question) => {
        if (question.type === 'predicate') return { type: 'predicate', name: question.name, probability: yesFor(question.instructions === predicateInstructions(JUDGE_QUESTION)) };
        const probabilities = question.choices.map((choice) => ({ value: choice.value.kind === 'Truth' ? choice.value.truth : choice.value.text, probability: 1 / question.choices.length }));
        return { type: 'choice', name: question.name, choice: probabilities[0]?.value ?? null, confidence: 0, probabilities };
      });
      const usage = scriptedUsage(sent, answers.length);
      return {
        status: 200,
        body: JSON.stringify({ model: service.model, answers, usage: { input_tokens: usage.input, output_tokens: usage.output, total_tokens: usage.input + usage.output } }),
        used: used(usage.input, usage.output),
      };
    }
    case 'ZeroShotClassification': {
      const request = parseJson(zeroShotRequest, text);
      if (!request.ok) return refused(`the request does not parse at ${request.error.path}`);
      const labels = request.value.parameters.candidate_labels;
      // The classifier reads no instructions: the judge's question is known by what its yes means.
      const yes = yesFor(labels[0] === JUDGE_QUESTION.yes);
      const scores = labels.length === 2 ? [yes, 1 - yes] : labels.map(() => 1 / labels.length);
      return { status: 200, body: JSON.stringify(labels.map((label, index) => ({ label, score: scores[index] }))), used: used(0, 0) };
    }
    case 'AnthropicMessages':
    case 'OpenAIResponses':
    case 'ChatCompletions':
      return structuredAnswer(service, sent);
  }
}
