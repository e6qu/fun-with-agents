// Loaded with `node --import` before the command line, for its tests: the far
// end of the network, in place of the vendor. The command line runs as a user
// runs it, with the vendor's SDK and the egress proxy; only the connection's
// other end is scripted. Nothing else is reached.
//
// `FWA_FAKE_MODEL` says how the model answers every request:
// - `say`: "Done.", and the turn ends;
// - `hang`: not at all, until the request is ended (as stopping a turn ends it);
// - `script`: the replies in the JSON file `FWA_FAKE_SCRIPT` names, one per request
//   in order, each `{"text": "..."}` or `{"tool": "<name>", "input": {...}}`, with
//   `"waitMs"` to answer only after that long (a turn a test types into while it
//   runs); a request past the last is answered "Done.".
// Each request is announced on standard error, so a test knows a turn is under way,
// with the number of images it carries.

import { readFileSync } from 'node:fs';
import process from 'node:process';

const ASKED = '# fake model: asked';

const mode = process.env['FWA_FAKE_MODEL'];
if (mode !== 'say' && mode !== 'hang' && mode !== 'script') throw new Error('FWA_FAKE_MODEL must be "say", "hang" or "script"');

type Scripted = ({ readonly text: string; readonly stopReason?: 'max_tokens' | 'refusal' } | { readonly tool: string; readonly input: unknown }) & { readonly waitMs?: number };

const script: readonly Scripted[] = mode === 'script' ? JSON.parse(readFileSync(process.env['FWA_FAKE_SCRIPT'] ?? '', 'utf8')) : [];
let asked = 0;

function blocks(reply: Scripted): readonly Readonly<Record<string, unknown> & { type: string }>[] {
  if ('text' in reply) {
    return [
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: reply.text } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: reply.stopReason ?? 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } },
    ];
  }
  return [
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: `toolu_fake_${asked}`, name: reply.tool, input: {} } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(reply.input) } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 2 } },
  ];
}

function events(model: string, reply: Scripted): string {
  const sent = [
    { type: 'message_start', message: { id: 'msg_fake', type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } },
    ...blocks(reply),
    { type: 'message_stop' },
  ];
  return sent.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
}

globalThis.fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.host !== 'api.anthropic.com' || url.pathname !== '/v1/messages') throw new Error(`the fake network has nothing at ${url.href}`);
  // The egress proxy hands the body on as bytes.
  const body = typeof init?.body === 'string' ? init.body : init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : '';
  const images = body.split('"type":"image"').length - 1;
  process.stderr.write(`${ASKED}\n# fake model: ${images} images\n`);
  if (mode === 'hang') {
    const signal = init?.signal;
    return new Promise((_resolve, reject) => {
      if (signal === undefined || signal === null) return;
      signal.addEventListener('abort', () => reject(signal.reason));
    });
  }
  // The answer names the model the request asked for, as the vendor's does.
  const request: unknown = body === '' ? undefined : JSON.parse(body);
  const model = typeof request === 'object' && request !== null && 'model' in request && typeof request.model === 'string' ? request.model : 'unknown';
  const reply: Scripted = script[asked] ?? { text: 'Done.' };
  asked += 1;
  if (reply.waitMs !== undefined) await new Promise((done) => setTimeout(done, reply.waitMs));
  return new Response(events(model, reply), { status: 200, headers: { 'content-type': 'text/event-stream' } });
};
