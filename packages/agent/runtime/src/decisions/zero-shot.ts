// A Hugging Face zero-shot classifier as a decision service (27.2): `POST
// /models/<model>` on the Inference Providers router (an inference endpoint
// of one's own speaks the same). Such a model scores a text against labels it
// was never trained on, by asking itself whether the text entails each label.
// A question's meanings are its labels: for a yes/no question, what yes means
// and what no means; for a choice, each option's description. With one label
// each, the scores are a distribution, and the score of the yes meaning is the
// yes. The model reads no instructions: the meanings must say everything.
//
// One question is one request: a request carries one set of labels, and the
// state goes as text, part by part, since the model reads text alone. The
// answer names no model, so the model answering is the one in the address,
// and it has no tokens to count: a service like this is priced per answer.
//
// No vendor library is used (D48).

import { err, ok, stateText } from '@fwa/core';
import type { DecisionFailure, DecisionQuestion, DecisionReply, NamedQuestion, Result } from '@fwa/core';
import { boolean, fields, list, number, parseError, string } from '@fwa/codec';
import type { Codec } from '@fwa/codec';
import type { EgressProxy } from '@fwa/egress';
import type { Decisions } from '@fwa/ports';
import type { DecisionService } from '../config/decisions-config.ts';
import { among, isStructure } from '../improve/codecs.ts';
import { answersTo, checkNames, exchange, malformed, parsed, replyOf, usageOf } from './exchange.ts';
import type { WireAnswer } from './wire.ts';

// --- what is sent ------------------------------------------------------------------------

interface ZeroShotParameters {
  readonly candidate_labels: readonly string[];
  /** `{}`: each label is the whole hypothesis, as written. */
  readonly hypothesis_template: string;
  /** Off: the labels compete, and their scores add up to one. */
  readonly multi_label: boolean;
}

export interface ZeroShotRequest {
  readonly inputs: string;
  readonly parameters: ZeroShotParameters;
}

export const zeroShotRequest: Codec<ZeroShotRequest> = fields<ZeroShotRequest>({
  inputs: string,
  parameters: fields<ZeroShotParameters>({ candidate_labels: list(string), hypothesis_template: string, multi_label: boolean }),
});

/** Each option's name with its label. Labels are the meanings; where two are the same text, each is told apart by its name. */
export function zeroShotLabels(question: DecisionQuestion): readonly (readonly [string, string])[] {
  const meanings: readonly (readonly [string, string])[] = question.kind === 'YesNo' ? [['true', question.yes], ['false', question.no]] : question.options.map((option) => [option.name, option.description]);
  const texts = meanings.map(([, meaning]) => meaning.trim());
  if (new Set(texts).size === texts.length && !texts.includes('')) return meanings.map(([name], index) => [name, texts[index] ?? '']);
  return meanings.map(([name, meaning]) => [name, `${question.kind === 'YesNo' ? (name === 'true' ? 'yes' : 'no') : name}: ${meaning.trim()}`]);
}

// --- what comes back ---------------------------------------------------------------------

export interface LabelScore {
  readonly label: string;
  readonly score: number;
}

const labelScores = list(among<LabelScore>({ label: string, score: number }));

/** A list of labels with scores; or, as the older Inference API answers, the labels and the scores side by side. */
export const zeroShotResponse: Codec<readonly LabelScore[]> = {
  shape: { kind: 'Unknown' },
  read: (input, path) => {
    if (Array.isArray(input)) return labelScores.read(input, path);
    if (!isStructure(input)) return err(parseError(path, 'a list of labels with scores', input));
    const labels = list(string).read(input['labels'], `${path}.labels`);
    if (!labels.ok) return labels;
    const scores = list(number).read(input['scores'], `${path}.scores`);
    if (!scores.ok) return scores;
    if (labels.value.length !== scores.value.length) return err(parseError(`${path}.scores`, `${labels.value.length} scores, one for each label`, input['scores']));
    return ok(labels.value.map((label, index) => ({ label, score: scores.value[index] ?? 0 })));
  },
  encode: (value) => labelScores.encode(value),
};

function toWire(named: NamedQuestion, labels: readonly (readonly [string, string])[], scores: readonly LabelScore[]): Result<WireAnswer, DecisionFailure> {
  for (const given of scores) {
    if (!labels.some(([, label]) => label === given.label)) return malformed(`the answer to "${named.name}" scores the label "${given.label.slice(0, 80)}", which was not given`);
    if (scores.filter((other) => other.label === given.label).length > 1) return malformed(`the answer to "${named.name}" scores a label twice`);
  }
  const probabilities: (readonly [string, number])[] = [];
  for (const [name, label] of labels) {
    const found = scores.find((given) => given.label === label);
    if (found === undefined) return malformed(`the answer to "${named.name}" does not score the label "${label.slice(0, 80)}"`);
    probabilities.push([name, found.score]);
  }
  if (named.question.kind === 'Choice') return ok({ kind: 'Choice', probabilities });
  const yes = probabilities.find(([name]) => name === 'true');
  return yes === undefined ? malformed(`the answer to "${named.name}" has no score for yes`) : ok({ kind: 'Noul', yes: yes[1] });
}

export function zeroShotDecisions(egress: EgressProxy, service: DecisionService): Decisions {
  return {
    ask: async (request, context): Promise<Result<DecisionReply, DecisionFailure>> => {
      checkNames(request);
      const given: (readonly [string, WireAnswer])[] = [];
      for (const named of request.questions) {
        const labels = zeroShotLabels(named.question);
        const body = zeroShotRequest.encode({ inputs: stateText(request.state), parameters: { candidate_labels: labels.map(([, label]) => label), hypothesis_template: '{}', multi_label: false } });
        const text = await exchange(egress, service, context, [], body);
        if (!text.ok) return text;
        const scores = parsed(zeroShotResponse, text.value);
        if (!scores.ok) return scores;
        const answer = toWire(named, labels, scores.value);
        if (!answer.ok) return answer;
        given.push([named.name, answer.value]);
      }
      const answers = answersTo(request.questions, given);
      if (!answers.ok) return answers;
      const usage = usageOf(0, 0);
      return usage.ok ? ok(replyOf(answers.value, usage.value)) : usage;
    },
  };
}
