// Loaded with `node --import` before the command line, for the tests of
// `fwa egress serve` and for examples/interop/try.sh: the two vendors at the
// far end of the network, in place of api.anthropic.com and api.openai.com. Each answers a call that carries
// the key the test put in the proxy's environment, and refuses one that does
// not, as the vendor would; each streams when the call asks for it. The
// answer's text says the key back, so that a test can see it is redacted.
// Each call is announced on standard error. Nothing else is reached.
//
// OpenAI's sign-in endpoint is here too, for a ChatGPT sign-in (24.4): with
// FWA_FAKE_CHATGPT_CLIENT and FWA_FAKE_CHATGPT_REFRESH set, it renews the
// sign-in that holds that refresh token, replacing it each time as OpenAI
// does, and the Responses API takes the access token it gave last; it gives a
// first sign-in's tokens for a code `code-<nonce>`, so that the ID token
// names the nonce the sign-in sent.

import process from 'node:process';

const ANTHROPIC_KEY = process.env['FWA_FAKE_ANTHROPIC_KEY'];
const OPENAI_KEY = process.env['FWA_FAKE_OPENAI_KEY'];
const CHATGPT_CLIENT = process.env['FWA_FAKE_CHATGPT_CLIENT'];
const PLAN_SCOPE = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
let chatgptRefresh = process.env['FWA_FAKE_CHATGPT_REFRESH'];
let chatgptAccess: string | undefined;
let chatgptIssued = 0;

/** OpenAI's token endpoint for a ChatGPT sign-in: a refresh token grant, or a first sign-in's code. */
function chatgptToken(form: URLSearchParams): Response {
  const refused = (error: string): Response => new Response(JSON.stringify({ error }), { status: 400, headers: { 'content-type': 'application/json' } });
  if (CHATGPT_CLIENT === undefined || form.get('client_id') !== CHATGPT_CLIENT) return refused('invalid_client');
  if (form.get('resource') !== 'https://api.openai.com/v1') return refused('invalid_target');
  const grant = form.get('grant_type');
  const code = form.get('code') ?? '';
  let idToken: string | undefined;
  if (grant === 'refresh_token') {
    if (chatgptRefresh === undefined || form.get('refresh_token') !== chatgptRefresh) return refused('invalid_grant');
  } else if (grant === 'authorization_code' && code.startsWith('code-') && (form.get('code_verifier') ?? '').length >= 43) {
    const part = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');
    idToken = `${part({ alg: 'RS256' })}.${part({ iss: 'https://auth.openai.com', aud: CHATGPT_CLIENT, sub: 'user-fake', email: 'person@example.com', nonce: code.slice('code-'.length), exp: Math.floor(Date.now() / 1000) + 3600 })}.signature`;
  } else {
    return refused('unsupported_grant_type');
  }
  chatgptIssued += 1;
  chatgptAccess = `at_fake_${String(chatgptIssued)}_0123456789abcdef`;
  chatgptRefresh = `rt_fake_${String(chatgptIssued)}_0123456789abcdef`;
  process.stderr.write(`# fake vendor: chatgpt sign-in ${grant === 'refresh_token' ? 'renewed' : 'made'}\n`);
  const answer = { access_token: chatgptAccess, token_type: 'Bearer', expires_in: 3600, scope: PLAN_SCOPE, refresh_token: chatgptRefresh, ...(idToken === undefined ? {} : { id_token: idToken }) };
  return new Response(JSON.stringify(answer), { status: 200, headers: { 'content-type': 'application/json' } });
}

function sse(events: readonly { readonly type: string; readonly [field: string]: unknown }[]): string {
  return events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
}

// What a fake says: text, or a call of one tool (for trying an agent's own
// loop against the edge: FWA_FAKE_ANTHROPIC_TOOL or FWA_FAKE_OPENAI_TOOL holds
// `{"name": ..., "input": ...}`, asked for once, before any tool result).
// Each agent names an MCP server's tools its own way (`mcp__fwa__write_file`,
// `fwa_write_file`, ...), so a name written `fwa:write_file` stands for the
// first tool the request declares whose name holds `fwa` and ends with
// `write_file`; when it declares none, the fake says which tools it saw.
// A tool inside a Responses `namespace` tool (as Codex declares an MCP
// server's) is matched by `<namespace>.<name>` and called with its namespace.
type Said =
  | { readonly kind: 'Text'; readonly text: string }
  | { readonly kind: 'Tool'; readonly name: string; readonly namespace?: string; readonly input: unknown };

interface Declared {
  readonly name: string;
  readonly namespace?: string;
}

function named(tool: unknown): string | undefined {
  return typeof tool === 'object' && tool !== null && 'name' in tool && typeof tool.name === 'string' ? tool.name : undefined;
}

/** The tools a request declares: Anthropic's `tools[].name`, or the Responses API's function tools and the tools of its namespaces. */
function declaredTools(body: unknown): readonly Declared[] {
  if (typeof body !== 'object' || body === null || !('tools' in body) || !Array.isArray(body.tools)) return [];
  const found: Declared[] = [];
  for (const tool of body.tools as unknown[]) {
    const name = named(tool);
    if (name === undefined) continue;
    const inner = typeof tool === 'object' && tool !== null && 'type' in tool && tool.type === 'namespace' && 'tools' in tool && Array.isArray(tool.tools) ? (tool.tools as unknown[]) : undefined;
    if (inner === undefined) {
      found.push({ name });
      continue;
    }
    for (const member of inner) {
      const memberName = named(member);
      if (memberName !== undefined) found.push({ name: memberName, namespace: name });
    }
  }
  return found;
}

const shown = (tool: Declared): string => (tool.namespace === undefined ? tool.name : `${tool.namespace}.${tool.name}`);

/** The call the variable asks for, with a pattern resolved against the declared tools; text when it asks for none. */
function scriptedTool(variable: string, body: unknown, result: string | undefined, text: string): Said {
  const tool = process.env[variable];
  if (tool === undefined || tool === '' || result !== undefined) return { kind: 'Text', text };
  const asked = JSON.parse(tool) as { name: string; input: unknown };
  const declared = declaredTools(body);
  const pattern = /^(\w+):(\w+)$/.exec(asked.name);
  if (pattern === null) return { kind: 'Tool', name: asked.name, input: asked.input };
  const [, server = '', suffix = ''] = pattern;
  const found = declared.find((tool) => shown(tool).includes(server) && tool.name.endsWith(suffix));
  if (found === undefined) return { kind: 'Text', text: `no tool matches ${asked.name}; the request declared: ${declared.map(shown).join(' ')}` };
  return found.namespace === undefined ? { kind: 'Tool', name: found.name, input: asked.input } : { kind: 'Tool', name: found.name, namespace: found.namespace, input: asked.input };
}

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
  const result = toolResultOf(body);
  return scriptedTool('FWA_FAKE_ANTHROPIC_TOOL', body, result, result === undefined ? `you sent ${key}` : `you sent ${key}; the tool said: ${result}`);
}

/** The output of the function call result the Responses request carries, if it carries one. */
function functionOutputOf(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null || !('input' in body) || !Array.isArray(body.input)) return undefined;
  for (const item of body.input as unknown[]) {
    if (typeof item === 'object' && item !== null && 'type' in item && item.type === 'function_call_output' && 'output' in item) {
      return typeof item.output === 'string' ? item.output : JSON.stringify(item.output);
    }
  }
  return undefined;
}

function openaiSaid(body: unknown, key: string): Said {
  const result = functionOutputOf(body);
  return scriptedTool('FWA_FAKE_OPENAI_TOOL', body, result, result === undefined ? `you sent ${key}` : `you sent ${key}; the tool said: ${result}`);
}

function openai(stream: boolean, said: Said): Response {
  // As the Responses API reports usage; Codex refuses a completed response without total_tokens.
  const usage = { input_tokens: 300, input_tokens_details: { cached_tokens: 100 }, output_tokens: 40, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 340 };
  if (said.kind === 'Tool') return openaiCall(stream, said.name, said.namespace, JSON.stringify(said.input), usage);
  const text = said.text;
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

/** One function call, as the Responses API answers it. */
function openaiCall(stream: boolean, name: string, namespace: string | undefined, args: string, usage: object): Response {
  const item = { id: 'fc_fake', type: 'function_call', status: 'completed', call_id: 'call_fake', name, ...(namespace === undefined ? {} : { namespace }), arguments: args };
  const response = { id: 'resp_fake', object: 'response', status: 'completed', output: [item], usage };
  if (!stream) return new Response(JSON.stringify(response), { status: 200, headers: { 'content-type': 'application/json' } });
  const events = sse([
    { type: 'response.created', response: { ...response, status: 'in_progress', output: [], usage: null } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', arguments: '' } },
    { type: 'response.function_call_arguments.delta', output_index: 0, item_id: 'fc_fake', delta: args },
    { type: 'response.function_call_arguments.done', output_index: 0, item_id: 'fc_fake', arguments: args },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response },
  ]);
  return new Response(events, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

globalThis.fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (url.host === 'auth.openai.com' && url.pathname === '/api/accounts/oauth/token') return chatgptToken(new URLSearchParams(await request.text()));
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
    const signedIn = chatgptAccess !== undefined && key === `Bearer ${chatgptAccess}`;
    process.stderr.write(`# fake vendor: openai ${signedIn ? 'with the sign-in\'s token' : key === `Bearer ${OPENAI_KEY}` ? 'with the key' : 'without the key'}\n`);
    if (key !== `Bearer ${OPENAI_KEY}` && !signedIn) return new Response('{"error":{"message":"Incorrect API key provided"}}', { status: 401 });
    return openai(stream, openaiSaid(body, key));
  }
  throw new Error(`the fake network has nothing at ${url.href}`);
};
