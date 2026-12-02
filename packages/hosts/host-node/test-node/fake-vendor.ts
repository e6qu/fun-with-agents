// Loaded with `node --import` before the command line, for the tests of
// `fwa egress serve` and for examples/interop/try.sh: the two vendors at the far end of the network, in place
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

// What the Anthropic fake says: text, or a call of one tool (for trying an
// agent's own loop against the edge by hand: FWA_FAKE_ANTHROPIC_TOOL holds
// `{"name": ..., "input": ...}`, asked for once, before any tool result).
type Said = { readonly kind: 'Text'; readonly text: string } | { readonly kind: 'Tool'; readonly name: string; readonly input: unknown };

function anthropic(stream: boolean, model: string, said: Said): Response {
  const usage = { input_tokens: 1000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 500 };
  const stop = said.kind === 'Text' ? 'end_turn' : 'tool_use';
  const block = said.kind === 'Text' ? { type: 'text', text: said.text } : { type: 'tool_use', id: 'toolu_fake', name: said.name, input: said.input };
  if (!stream) {
    const body = { id: 'msg_fake', type: 'message', role: 'assistant', model, content: [block], stop_reason: stop, stop_sequence: null, usage };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  const opened = said.kind === 'Text' ? { type: 'text', text: '' } : { ...block, input: {} };
  const delta = said.kind === 'Text' ? { type: 'text_delta', text: said.text } : { type: 'input_json_delta', partial_json: JSON.stringify(said.input) };
  const events = sse([
    { type: 'message_start', message: { id: 'msg_fake', type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { ...usage, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: opened },
    { type: 'content_block_delta', index: 0, delta },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 500 } },
    { type: 'message_stop' },
  ]);
  return new Response(events, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

/** The text of the tool result the last message carries, if it carries one. */
function toolResultOf(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null || !('messages' in body) || !Array.isArray(body.messages)) return undefined;
  const last: unknown = body.messages.at(-1);
  if (typeof last !== 'object' || last === null || !('content' in last) || !Array.isArray(last.content)) return undefined;
  for (const part of last.content as unknown[]) {
    if (typeof part === 'object' && part !== null && 'type' in part && part.type === 'tool_result' && 'content' in part) {
      return typeof part.content === 'string' ? part.content : JSON.stringify(part.content);
    }
  }
  return undefined;
}

function anthropicSaid(body: unknown, key: string): Said {
  const tool = process.env['FWA_FAKE_ANTHROPIC_TOOL'];
  const result = toolResultOf(body);
  if (tool !== undefined && tool !== '' && result === undefined) {
    const asked = JSON.parse(tool) as { name: string; input: unknown };
    return { kind: 'Tool', name: asked.name, input: asked.input };
  }
  return { kind: 'Text', text: result === undefined ? `you sent ${key}` : `you sent ${key}; the tool said: ${result}` };
}

function openai(stream: boolean, text: string): Response {
  const usage = { input_tokens: 300, input_tokens_details: { cached_tokens: 100 }, output_tokens: 40 };
  const part = { type: 'output_text', text, annotations: [] };
  const item = { id: 'msg_fake', type: 'message', status: 'completed', role: 'assistant', content: [part] };
  const response = { id: 'resp_fake', object: 'response', status: 'completed', output: [item], usage };
  if (!stream) return new Response(JSON.stringify(response), { status: 200, headers: { 'content-type': 'application/json' } });
  // The events of one text answer, in the order the Responses API sends them.
  const at = { output_index: 0, item_id: 'msg_fake', content_index: 0 };
  const events = sse([
    { type: 'response.created', response: { ...response, status: 'in_progress', output: [], usage: null } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
    { type: 'response.content_part.added', ...at, part: { ...part, text: '' } },
    { type: 'response.output_text.delta', ...at, delta: text },
    { type: 'response.output_text.done', ...at, text },
    { type: 'response.content_part.done', ...at, part },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response },
  ]);
  return new Response(events, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

globalThis.fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  const body: unknown = JSON.parse(await request.text());
  const stream = typeof body === 'object' && body !== null && 'stream' in body && body.stream === true;
  const model = typeof body === 'object' && body !== null && 'model' in body && typeof body.model === 'string' ? body.model : '';
  if (url.host === 'api.anthropic.com' && url.pathname === '/v1/messages') {
    // The Messages API takes the key in x-api-key, or as a bearer token (the shipped configurations attach it so).
    const key = request.headers.get('x-api-key') ?? request.headers.get('authorization')?.replace(/^Bearer /, '') ?? null;
    process.stderr.write(`# fake vendor: anthropic ${key === ANTHROPIC_KEY ? 'with the key' : 'without the key'}\n`);
    if (key !== ANTHROPIC_KEY) return new Response('{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}', { status: 401 });
    return anthropic(stream, model, anthropicSaid(body, key));
  }
  if (url.host === 'api.openai.com' && url.pathname === '/v1/responses') {
    const key = request.headers.get('authorization');
    process.stderr.write(`# fake vendor: openai ${key === `Bearer ${OPENAI_KEY}` ? 'with the key' : 'without the key'}\n`);
    if (key !== `Bearer ${OPENAI_KEY}`) return new Response('{"error":{"message":"Incorrect API key provided"}}', { status: 401 });
    return openai(stream, `you sent ${key}`);
  }
  throw new Error(`the fake network has nothing at ${url.href}`);
};
