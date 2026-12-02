// Run by `sdk-environment.test.ts` under Deno with the launcher's environment
// permission and nothing else granted: the Anthropic adapter makes one model call
// through the SDK against a stand-in fetch, and prints how it ended.
import '../../src/cli/deno-environment.ts';
import { Count, EffectId, MicroUsd, ModelName } from '@fwa/core';
import type { ModelRequest, ToolInvocation } from '@fwa/core';
import { anthropicProvider } from '@fwa/provider-anthropic';

function must<T>(result: { ok: true; value: T } | { ok: false }): T {
  if (result.ok) return result.value;
  throw new Error('a fixture value did not parse');
}
const usd = (n: number) => must(MicroUsd.parse(n));
const request: ModelRequest = {
  model: {
    provider: 'anthropic',
    model: must(ModelName.parse('claude-haiku-5-5')),
    maxOutputTokens: must(Count.parse(100)),
    effort: 'medium',
    pricing: { inputPerMillion: usd(100_000), outputPerMillion: usd(500_000), cacheReadPerMillion: usd(10_000), cacheWritePerMillion: usd(125_000) },
  },
  purpose: 'Turn',
  tools: [],
  system: 'You are a test.',
  injected: [],
  items: [{ kind: 'User', text: 'hello', images: [] }],
};
const events = [
  { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-haiku-5-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 0 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello.' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } },
  { type: 'message_stop' },
];
const stub: typeof fetch = async () => new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
const result = await anthropicProvider().call(request, {
  idempotencyKey: must(EffectId.parse('main#1:model')),
  signal: new AbortController().signal,
  fetch: stub,
  parseToolCall: (): ToolInvocation => {
    throw new Error('no tool was offered');
  },
  onDelta: () => undefined,
  image: (): Uint8Array => {
    throw new Error('no image was sent');
  },
});
console.log(result.ok ? `answered: ${JSON.stringify(result.value.parts)}` : `failed: ${JSON.stringify(result.error)}`);
