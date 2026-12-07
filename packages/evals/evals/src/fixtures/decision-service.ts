// A stand-in for a decision service (design 27.2). It speaks the one request
// such a service takes, `POST /v1/systemone`, as the service's documentation
// describes it, keeps what it was asked, and answers what a test tells it to.
//
// It was written from the documentation, not from a recording: no request of
// this project has reached the hosted service or an open server. What it
// refuses is what the documentation says a server refuses: a request without
// the key (401), one that is not JSON (415), one whose body does not have the
// documented shape (422, with `detail`). Any other path is answered 404, so a
// test sees a request that should never have been sent.
//
// It imports nothing from Node, so it can be bundled wherever the agent is.

export interface DecisionServiceQuestion {
  readonly name: string;
  readonly type: string;
  readonly instructions: string;
  /** Each option with what it means, in the order sent. */
  readonly criteria: readonly (readonly [string, string])[];
}

export interface DecisionServiceRequest {
  readonly method: string;
  readonly path: string;
  /** The `authorization` header as it arrived, or the empty text. */
  readonly authorization: string;
  readonly body: string;
  /** What the body held, when it had the documented shape. Empty otherwise. */
  readonly model: string;
  /** The state as JSON text: an object of named parts, as the agent sends it. */
  readonly state: string;
  readonly questions: readonly DecisionServiceQuestion[];
}

/** What a test has the stand-in answer one well-formed request with. */
export type StandInAnswer =
  /** Every question is answered as a yes/no question, with this probability of "yes". */
  | { readonly kind: 'Yes'; readonly probability: number }
  /** Every question is answered as a yes/no question, each with its own probability of "yes". */
  | { readonly kind: 'PerQuestion'; readonly probability: (question: DecisionServiceQuestion) => number }
  /** These answers, by question name, as the JSON a server would write for each. */
  | { readonly kind: 'Answers'; readonly answers: { readonly [name: string]: object } }
  /** The same, from a server that names another model than the one asked for. */
  | { readonly kind: 'AsModel'; readonly model: string; readonly probability: number }
  /** This status and body, whatever they are. */
  | { readonly kind: 'Raw'; readonly status: number; readonly body: string; readonly headers?: { readonly [name: string]: string } };

export interface FakeDecisionServiceOptions {
  /** The host name the requests are for. */
  readonly host: string;
  /** The path of the one request, such as `/v1/systemone`. */
  readonly path: string;
  /** The key a request must carry, as the proxy attaches it. */
  readonly token: string;
  /** `count` is how many requests there have been, this one included. */
  readonly answer: (request: DecisionServiceRequest, count: number) => StandInAnswer;
  /** Called after a request was recorded and before it is answered. */
  readonly applied: (count: number) => void;
}

export interface FakeDecisionService {
  readonly fetch: typeof fetch;
  readonly requests: () => readonly DecisionServiceRequest[];
}

function json(status: number, value: object): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
}

function isRecord(value: unknown): value is { readonly [key: string]: unknown } {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The questions of a body, or nothing when the body does not have the documented shape. */
function questionsOf(value: unknown): readonly DecisionServiceQuestion[] | undefined {
  if (!isRecord(value)) return undefined;
  const out: DecisionServiceQuestion[] = [];
  for (const [name, question] of Object.entries(value)) {
    if (!isRecord(question)) return undefined;
    const { type, instructions, criteria } = question;
    if (typeof type !== 'string' || typeof instructions !== 'string' || !isRecord(criteria)) return undefined;
    const options: (readonly [string, string])[] = [];
    for (const [option, meaning] of Object.entries(criteria)) {
      if (typeof meaning !== 'string') return undefined;
      options.push([option, meaning]);
    }
    // A yes/no question states both meanings, under `true` and `false`.
    if (type === 'noul' && (options.length !== 2 || !options.some(([option]) => option === 'true') || !options.some(([option]) => option === 'false'))) return undefined;
    if (type !== 'noul' && type !== 'choice') return undefined;
    out.push({ name, type, instructions, criteria: options });
  }
  return out.length === 0 ? undefined : out;
}

/** The tokens a server would count for a request: about one for every four bytes. */
export function standInInputTokens(body: string): number {
  return Math.ceil(new TextEncoder().encode(body).length / 4);
}

/** The body of a well-formed answer. */
export function decisionResponseBody(model: string, answers: { readonly [name: string]: object }, inputTokens: number): string {
  return JSON.stringify({ model, answers, usage: { input_tokens: inputTokens, output_tokens: Object.keys(answers).length } });
}

export function fakeDecisionService(options: FakeDecisionServiceOptions): FakeDecisionService {
  const requests: DecisionServiceRequest[] = [];
  return {
    requests: () => requests,
    fetch: async (input, init) => {
      const asked = new Request(input, init);
      const url = new URL(asked.url);
      if (url.host !== options.host) throw new Error(`the decision service stand-in was asked for ${url.host}`);
      const body = await asked.text();
      let parsed: unknown;
      try {
        parsed = JSON.parse(body);
      } catch {
        parsed = undefined;
      }
      const model = isRecord(parsed) && typeof parsed['model'] === 'string' ? parsed['model'] : '';
      const state = isRecord(parsed) && 'state' in parsed ? (typeof parsed['state'] === 'string' ? parsed['state'] : JSON.stringify(parsed['state'])) : '';
      const questions = isRecord(parsed) ? questionsOf(parsed['questions']) : undefined;
      const request: DecisionServiceRequest = { method: asked.method, path: url.pathname, authorization: asked.headers.get('authorization') ?? '', body, model, state, questions: questions ?? [] };
      requests.push(request);
      options.applied(requests.length);
      if (request.method !== 'POST' || request.path !== options.path) return json(404, { error: 'not_found' });
      if (request.authorization !== `Bearer ${options.token}`) return json(401, { error: 'unauthorized' });
      if (!(asked.headers.get('content-type') ?? '').startsWith('application/json')) return json(415, { error: 'unsupported_media_type' });
      if (model === '' || questions === undefined || !isRecord(parsed) || !('state' in parsed)) {
        return json(422, { detail: [{ loc: ['body'], msg: 'the body does not have the documented shape', type: 'value_error' }] });
      }
      const answer = options.answer(request, requests.length);
      const tokens = standInInputTokens(body);
      const noul = (probability: number): { readonly [name: string]: object } => Object.fromEntries(questions.map((question) => [question.name, { type: 'noul', noul: probability }]));
      switch (answer.kind) {
        case 'Yes':
          return new Response(decisionResponseBody(model, noul(answer.probability), tokens), { status: 200, headers: { 'content-type': 'application/json' } });
        case 'PerQuestion':
          return new Response(decisionResponseBody(model, Object.fromEntries(questions.map((question) => [question.name, { type: 'noul', noul: answer.probability(question) }])), tokens), { status: 200, headers: { 'content-type': 'application/json' } });
        case 'Answers':
          return new Response(decisionResponseBody(model, answer.answers, tokens), { status: 200, headers: { 'content-type': 'application/json' } });
        case 'AsModel':
          return new Response(decisionResponseBody(answer.model, noul(answer.probability), tokens), { status: 200, headers: { 'content-type': 'application/json' } });
        case 'Raw':
          return new Response(answer.body, { status: answer.status, headers: { 'content-type': 'application/json', ...answer.headers } });
      }
    },
  };
}
