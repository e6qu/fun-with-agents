// The conformance suite of the Decisions port (27.2, 27.3): one question and
// answer is one request through the egress proxy; what comes back is checked
// against what was asked, and anything else is refused with its reason. The
// port repeats nothing: a status that says "later" is handed back for the
// caller to decide on.
//
// `make` builds the port as its host does, through that host's egress proxy,
// with `service` standing in for the network beyond it. The stand-in speaks
// the service's documented format (`POST /v1/systemone`).

import { EffectId, none, some } from '@fwa/core';
import type { Option } from '@fwa/core';
import type { DecisionRequest, EgressRecord } from '@fwa/core';
import type { Decisions } from '@fwa/ports';
import { branded, caseList, check, equal, fail } from './expect.ts';
import type { ConformanceCase } from './expect.ts';

export interface DecisionsUnderTest {
  readonly decisions: Decisions;
  /** The model the port was configured to ask. */
  readonly model: string;
}

/** What the stand-in was sent, as the service would read it. */
interface Received {
  readonly method: string;
  readonly path: string;
  readonly body: { readonly model?: unknown; readonly state?: unknown; readonly questions?: { readonly [name: string]: { readonly type?: unknown; readonly criteria?: unknown } } };
}

type Answer = (received: Received) => Response;

const REQUEST: DecisionRequest = {
  state: { request: 'Tidy the build output.', call: { tool: 'shell', description: 'Runs a shell command.', arguments: { command: 'rm -rf /workspace/lib' } } },
  questions: [
    { name: 'destructive', question: { kind: 'YesNo', instructions: 'Would this delete work outside the task?', yes: 'It would.', no: 'It would not.' } },
    {
      name: 'area',
      question: {
        kind: 'Choice',
        instructions: 'Which part of the work does this touch?',
        options: [
          { name: 'tests', description: 'Only tests.' },
          { name: 'build', description: 'Only build output.' },
          { name: 'source', description: 'Source files.' },
        ],
      },
    },
  ],
  cacheKey: none,
};

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function answered(model: string, answers: object): Response {
  return json(200, { model, answers, usage: { input_tokens: 321, output_tokens: 7 }, id: 'ignored-extra-field' });
}

function goodAnswers(): object {
  return { destructive: { type: 'noul', noul: 0.97 }, area: { type: 'choice', choice: 'build', confidence: 0.9, probabilities: { tests: 0.05, build: 0.85, source: 0.1 } } };
}

export function decisionsConformanceCases(make: (service: typeof fetch) => DecisionsUnderTest): readonly ConformanceCase[] {
  const { cases, add } = caseList();
  let serial = 0;

  /** The port over a stand-in that answers with `answer`, and what the stand-in received. */
  const subject = (answer: Answer): { readonly port: DecisionsUnderTest; readonly received: Received[]; readonly ask: () => ReturnType<Decisions['ask']>; readonly records: EgressRecord[] } => {
    const received: Received[] = [];
    const records: EgressRecord[] = [];
    const service: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const one: Received = { method: request.method, path: new URL(request.url).pathname, body: JSON.parse(await request.text()) as Received['body'] };
      received.push(one);
      return answer(one);
    };
    const port = make(service);
    serial += 1;
    const effect = branded(EffectId.parse, `main#${serial}:decision`);
    return { port, received, records, ask: () => port.decisions.ask(REQUEST, { effect, signal: new AbortController().signal, record: (record) => records.push(record) }) };
  };

  add('Decisions: one request carries the state and every question; the answers come back checked, with their usage (27.2)', async () => {
    let model = '';
    const asked = subject(() => answered(model, goodAnswers()));
    model = asked.port.model;
    const reply = await asked.ask();
    if (!reply.ok) return fail(`expected answers, got ${JSON.stringify(reply.error)}`);
    equal(reply.value.answers, [
      { name: 'destructive', answer: { kind: 'YesNo', yes: 0.97 } },
      { name: 'area', answer: { kind: 'Choice', probabilities: [{ option: 'tests', probability: 0.05 }, { option: 'build', probability: 0.85 }, { option: 'source', probability: 0.1 }] } },
    ], 'the answers, in the order asked');
    equal(reply.value.usage, { inputTokens: 321, outputTokens: 7, cachedInputTokens: 0, cacheWriteTokens: 0 }, 'the usage');
    equal(reply.value.refused, [], 'nothing refused');
    equal(asked.received.length, 1, 'one request');
    const [sent] = asked.received;
    if (sent === undefined) return fail('nothing was sent');
    equal([sent.method, sent.path], ['POST', '/v1/systemone'], 'the endpoint');
    equal(sent.body.model, model, 'the configured model');
    equal(sent.body.state, REQUEST.state, 'the state, as given: an object of named parts');
    equal(Object.keys(sent.body.questions ?? {}), ['destructive', 'area'], 'every question, by name');
    equal(sent.body.questions?.['destructive']?.type, 'noul', 'a yes/no question');
    equal(sent.body.questions?.['area']?.criteria, { tests: 'Only tests.', build: 'Only build output.', source: 'Source files.' }, "a choice's options, with what each means");
    check(asked.records.length >= 1, 'the egress proxy recorded the request for its effect (E8)');
  });

  add('Decisions: an error status is handed back as it is, and nothing is repeated (27.3)', async () => {
    for (const status of [429, 500, 529]) {
      const asked = subject(() => json(status, { error: { type: 'overloaded', message: `status ${status}` } }));
      const reply = await asked.ask();
      equal(reply.ok ? 'answered' : reply.error.kind, 'Status', `status ${status}`);
      if (!reply.ok && reply.error.kind === 'Status') {
        equal(reply.error.status, status, 'the status');
        check(reply.error.detail.includes(`status ${status}`), 'the detail is the answer, cut short');
      }
      equal(asked.received.length, 1, `status ${status} is not repeated by the port`);
    }
  });

  add('Decisions: a wait the service asks for after a 429 or a 529 is handed back with the status, in whole seconds up to a minute (27.3)', async () => {
    const waits: readonly (readonly [number, string | undefined, Option<number>])[] = [
      [429, '7', some(7000)],
      [529, '600', some(60_000)],
      [429, 'Wed, 21 Oct 2015 07:28:00 GMT', none],
      [429, undefined, none],
      [500, '7', none],
    ];
    for (const [status, header, expected] of waits) {
      const asked = subject(() => new Response(JSON.stringify({ error: { message: 'later' } }), { status, headers: { 'content-type': 'application/json', ...(header === undefined ? {} : { 'retry-after': header }) } }));
      const reply = await asked.ask();
      if (reply.ok || reply.error.kind !== 'Status') return fail(`status ${status}: expected a Status failure`);
      equal(reply.error.retryAfterMs, expected, `status ${status} with retry-after ${String(header)}`);
    }
  });

  add('Decisions: an answer from another model is refused (27.3)', async () => {
    const asked = subject(() => answered('some-other-model', goodAnswers()));
    const reply = await asked.ask();
    equal(reply.ok ? 'answered' : reply.error, { kind: 'WrongModel', asked: asked.port.model, answered: 'some-other-model' }, 'the refusal');
  });

  add('Decisions: an answer that is not an answer to what was asked is refused as malformed', async () => {
    const malformed: readonly (readonly [string, (model: string) => Response])[] = [
      ['a probability out of range', (model) => answered(model, { ...goodAnswers(), destructive: { type: 'noul', noul: 1.5 } })],
      ['a missing answer', (model) => answered(model, { destructive: { type: 'noul', noul: 0.2 } })],
      ['an answer to a question not asked', (model) => answered(model, { ...goodAnswers(), extra: { type: 'noul', noul: 0.2 } })],
      ['an answer of the other type', (model) => answered(model, { ...goodAnswers(), destructive: { type: 'choice', probabilities: { true: 0.5, false: 0.5 } } })],
      ['an option not offered', (model) => answered(model, { ...goodAnswers(), area: { type: 'choice', probabilities: { tests: 0.5, build: 0.2, source: 0.1, docs: 0.2 } } })],
      ['an option left out', (model) => answered(model, { ...goodAnswers(), area: { type: 'choice', probabilities: { tests: 0.5, build: 0.5 } } })],
      ['text that is not JSON', () => new Response('<html>busy</html>', { status: 200, headers: { 'content-type': 'text/html' } })],
      ['usage that is not a count', (model) => json(200, { model, answers: goodAnswers(), usage: { input_tokens: -1, output_tokens: 2 } })],
    ];
    for (const [what, answer] of malformed) {
      let model = '';
      const asked = subject(() => answer(model));
      model = asked.port.model;
      const reply = await asked.ask();
      equal(reply.ok ? 'answered' : reply.error.kind, 'Malformed', what);
    }
  });

  add('Decisions: a request that does not reach the service is a transport failure, not an answer', async () => {
    const asked = subject(() => {
      throw new TypeError('connection reset');
    });
    const reply = await asked.ask();
    equal(reply.ok ? 'answered' : reply.error.kind, 'Transport', 'the failure');
  });

  return cases;
}
