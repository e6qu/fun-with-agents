// Loaded with `node --import` before the command line, for the tests of
// `fwa egress serve`: the two vendors at the far end of the network, in place
// of api.anthropic.com and api.openai.com. Each answers a call that carries
// the key the test put in the proxy's environment, and refuses one that does
// not, as the vendor would; each streams when the call asks for it. The
// answer's text says the key back, so that a test can see it is redacted.
// Each call is announced on standard error. Nothing else is reached.

import process from 'node:process';

const ANTHROPIC_KEY = process.env['FWA_FAKE_ANTHROPIC_KEY'];
const OPENAI_KEY = process.env['FWA_FAKE_OPENAI_KEY'];

function sse(events: readonly { readonly type: string; readonly [field: string]: unknown }[]): string {
  return events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
}

function anthropic(stream: boolean, text: string): Response {
  const usage = { input_tokens: 1000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 500 };
  if (!stream) {
    const body = { id: 'msg_fake', type: 'message', role: 'assistant', content: [{ type: 'text', text }], stop_reason: 'end_turn', usage };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  const events = sse([
    { type: 'message_start', message: { id: 'msg_fake', type: 'message', role: 'assistant', content: [], usage: { ...usage, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 500 } },
    { type: 'message_stop' },
  ]);
  return new Response(events, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function openai(stream: boolean, text: string): Response {
  const usage = { input_tokens: 300, input_tokens_details: { cached_tokens: 100 }, output_tokens: 40 };
  const response = { id: 'resp_fake', object: 'response', status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }], usage };
  if (!stream) return new Response(JSON.stringify(response), { status: 200, headers: { 'content-type': 'application/json' } });
  const events = sse([
    { type: 'response.created', response: { ...response, status: 'in_progress', usage: null } },
    { type: 'response.output_text.delta', delta: text },
    { type: 'response.completed', response },
  ]);
  return new Response(events, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

globalThis.fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  const body: unknown = JSON.parse(await request.text());
  const stream = typeof body === 'object' && body !== null && 'stream' in body && body.stream === true;
  if (url.host === 'api.anthropic.com' && url.pathname === '/v1/messages') {
    const key = request.headers.get('x-api-key');
    process.stderr.write(`# fake vendor: anthropic ${key === ANTHROPIC_KEY ? 'with the key' : 'without the key'}\n`);
    if (key !== ANTHROPIC_KEY) return new Response('{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}', { status: 401 });
    return anthropic(stream, `you sent ${key}`);
  }
  if (url.host === 'api.openai.com' && url.pathname === '/v1/responses') {
    const key = request.headers.get('authorization');
    process.stderr.write(`# fake vendor: openai ${key === `Bearer ${OPENAI_KEY}` ? 'with the key' : 'without the key'}\n`);
    if (key !== `Bearer ${OPENAI_KEY}`) return new Response('{"error":{"message":"Incorrect API key provided"}}', { status: 401 });
    return openai(stream, `you sent ${key}`);
  }
  throw new Error(`the fake network has nothing at ${url.href}`);
};
