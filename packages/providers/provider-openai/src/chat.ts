// Chat Completions for compatible model services. Requests are stateless,
// including the per-call reasoning metadata required by some tool models.
import type { ChatCompletionMessageParam, ChatCompletionMessageFunctionToolCall } from 'openai/resources/chat/completions';
import { CallId, LOCAL_SOURCES, err, isLocalSource, jsonPayload, modelEndpoint, ok, toBase64 } from '@fwa/core';
import type { AssistantMessage, AssistantPart, CHAT_SOURCES, ImageRef, ModelFailure, ModelRequest, Result, StopCause } from '@fwa/core';
import type { ModelCallContext, ModelProvider } from '@fwa/ports';
import { CUT_OFF, REFUSED, failureOf, isRecord, sdk, textOf, toolsOf, unparseable, usageOf } from './common.ts';

type ChatSource = (typeof CHAT_SOURCES)[number] | (typeof LOCAL_SOURCES)[number];

export function localProviders(): ModelProvider[] {
  return LOCAL_SOURCES.map(chatProvider);
}

function messagesOf(request: ModelRequest, context: ModelCallContext): ChatCompletionMessageParam[] {
  const messages: ChatCompletionMessageParam[] = [{ role: 'system', content: request.system }];
  const images = (refs: readonly ImageRef[]) => refs.map((image) => ({
    type: 'image_url' as const, image_url: { url: `data:${image.mediaType};base64,${toBase64(context.image(image))}` },
  }));
  const data = (label: string, value: string) => messages.push({ role: 'user', content: `<data label=${JSON.stringify(label)}>\n${value}\n</data>` });
  for (const item of request.items) {
    switch (item.kind) {
      case 'User':
        messages.push({ role: 'user', content: item.images.length === 0 ? item.text : [...images(item.images), { type: 'text', text: item.text }] });
        break;
      case 'Note':
        messages.push({ role: 'user', content: `<system-note>\n${item.text}\n</system-note>` });
        break;
      case 'Data':
        data(item.label, textOf(item.content));
        break;
      case 'Assistant': {
        const calls: ChatCompletionMessageFunctionToolCall[] = [];
        const signatures = new Map<string, string>();
        let reasoning = '';
        let content = '';
        for (const part of item.message.parts) {
          if (part.kind === 'Text') content += part.text;
          if (part.kind === 'Reasoning' && part.provider === request.model.provider) {
            let saved: unknown;
            try {
              saved = JSON.parse(textOf(part.content));
            } catch {
              continue;
            }
            if (!isRecord(saved) || saved['baseUrl'] !== request.model.baseUrl || saved['model'] !== request.model.model) continue;
            if (typeof saved['reasoning'] === 'string') reasoning += saved['reasoning'];
            if (typeof saved['call'] === 'string' && typeof saved['signature'] === 'string') signatures.set(saved['call'], saved['signature']);
          }
          if (part.kind === 'ToolUse') {
            const signature = signatures.get(part.call);
            calls.push({
              id: part.call, type: 'function', function: { name: part.name, arguments: textOf(part.args) },
              ...(signature === undefined ? {} : { extra_content: { google: { thought_signature: signature } } }),
            });
          }
        }
        if (content || calls.length > 0) messages.push({
          role: 'assistant', content: content || null,
          ...(calls.length ? { tool_calls: calls } : {}),
          ...(reasoning ? { reasoning_content: reasoning } : {}),
        });
        break;
      }
      case 'ToolResults': {
        const attachments: ChatCompletionMessageParam[] = [];
        for (const result of item.results) {
          const content = textOf(result.content);
          messages.push({ role: 'tool', tool_call_id: result.call, content: result.status === 'Error' ? 'Error: ' + content : content });
          if (result.images.length) attachments.push({ role: 'user', content: [...images(result.images), { type: 'text', text: `Images from tool call ${result.call}` }] });
        }
        messages.push(...attachments);
        break;
      }
    }
  }
  for (const entry of request.injected) data(`Facts: ${entry.name}`, textOf(entry.content));
  return messages;
}

function parseChat(raw: unknown, request: ModelRequest, context: ModelCallContext, reasoning: string): Result<AssistantMessage, ModelFailure> {
  if (!isRecord(raw) || !Array.isArray(raw['choices']) || raw['choices'].length !== 1) return unparseable('$.choices', 'one choice', raw);
  const choice: unknown = raw['choices'][0];
  if (!isRecord(choice) || !isRecord(choice['message'])) return unparseable('$.choices[0].message', 'an assistant message', choice);
  const message = choice['message'];
  if (message['role'] !== 'assistant') return unparseable('$.choices[0].message.role', 'assistant', message['role']);
  const finish = choice['finish_reason'];
  const refusal = message['refusal'];
  if (refusal != null && typeof refusal !== 'string') return unparseable('$.choices[0].message.refusal', 'text or null', refusal);
  const calls = message['tool_calls'] ?? [];
  if (!Array.isArray(calls)) return unparseable('$.choices[0].message.tool_calls', 'a list', calls);
  let stop: StopCause;
  if (finish === 'content_filter' || (typeof refusal === 'string' && refusal)) stop = { kind: 'Refusal', detail: typeof refusal === 'string' ? refusal : 'content filter' };
  else if (finish === 'length') stop = { kind: 'MaxOutputTokens' };
  else if (finish === 'tool_calls' && calls.length > 0) stop = { kind: 'ToolUse' };
  else if (finish === 'stop' && calls.length === 0) stop = { kind: 'EndTurn' };
  else return unparseable('$.choices[0].finish_reason', 'a final reason consistent with the tool calls', finish);

  const usage = raw['usage'];
  if (!isRecord(usage)) return unparseable('$.usage', 'usage counts', usage);
  const counts = usageOf({
    input_tokens: usage['prompt_tokens'], output_tokens: usage['completion_tokens'],
    input_tokens_details: usage['prompt_tokens_details'],
  }, true);
  if (!counts.ok) return counts;
  const { provider, model, baseUrl } = request.model;
  const parts: AssistantPart[] = [];
  const save = (metadata: { reasoning: string } | { call: string; signature: string }) =>
    parts.push({ kind: 'Reasoning', provider, content: jsonPayload(JSON.stringify({ baseUrl, model, ...metadata })) });
  const thought = reasoning || message['reasoning_content'] || (isLocalSource(provider) && message['reasoning']);
  if (typeof thought === 'string' && thought) save({ reasoning: thought });
  const text = message['content'];
  if (typeof text === 'string' && text) parts.push({ kind: 'Text', text });
  else if (text != null && typeof text !== 'string') return unparseable('$.choices[0].message.content', 'text or null', text);
  const ids = new Set<string>();
  for (const call of calls) {
    const path = '$.choices[0].message.tool_calls[]';
    if (!isRecord(call) || call['type'] !== 'function' || !isRecord(call['function'])) return unparseable(path, 'a function call', call);
    const id = call['id'];
    const name = call['function']['name'];
    const input = call['function']['arguments'];
    if (typeof id !== 'string' || !CallId.is(id) || ids.has(id)) return unparseable(path + '.id', 'a distinct call id', id);
    ids.add(id);
    if (typeof name !== 'string' || typeof input !== 'string') return unparseable(path + '.function', 'a name and JSON argument string', call['function']);
    const extra = call['extra_content'];
    const google = isRecord(extra) ? extra['google'] : undefined;
    if (isRecord(google) && typeof google['thought_signature'] === 'string') save({ call: id, signature: google['thought_signature'] });
    const args = jsonPayload(input);
    const invocation = stop.kind === 'ToolUse' ? context.parseToolCall(name, args) :
      { kind: 'Invalid' as const, tool: name, args, problem: stop.kind === 'Refusal' ? REFUSED : CUT_OFF };
    parts.push({ kind: 'ToolUse', call: id, name, args, invocation });
  }
  if (stop.kind === 'EndTurn' && !text) return unparseable('$.choices[0].message.content', 'an answer', text);
  return ok({ parts, stop, usage: counts.value });
}

export function chatProvider(name: ChatSource): ModelProvider {
  return {
    name,
    call: async (request, context) => {
      const endpoint = modelEndpoint(name, request.model.baseUrl);
      if (!endpoint.ok || name !== request.model.provider) return err({ kind: 'UnsupportedCapability', capability: 'Chat Completions endpoint for this provider' });
      const local = isLocalSource(name);
      const client = sdk(local ? `https://${endpoint.value.host}/v1` : endpoint.value.baseUrl, context);
      const maximum = request.model.maxOutputTokens;
      const options = { signal: context.signal, headers: { 'Idempotency-Key': context.idempotencyKey, authorization: null } };
      try {
        const tools = toolsOf(request).map(({ name, description, parameters }) => ({ type: 'function' as const, function: { name, description, parameters } }));
        const body = {
          model: request.model.model, messages: messagesOf(request, context),
          // MLX forwards these options to the model's template. In a short
          // context, keep the reply budget for the answer and tool calls.
          ...((name === 'mlx' || name === 'puny') && request.model.effort === 'low'
            ? { chat_template_kwargs: { enable_thinking: false } } : {}),
          ...(tools.length ? { tools } : {}),
          ...(name === 'azure' || name === 'bedrock' ? { max_completion_tokens: maximum } : { max_tokens: maximum }),
        };
        // These endpoints can omit billed usage or tool metadata from a stream.
        if (local || name === 'bedrock' || name === 'vertex' || name === 'azure') {
          const answer = parseChat(await client.chat.completions.create(body, options), request, context, '');
          if (answer.ok) for (const part of answer.value.parts) if (part.kind === 'Text') context.onDelta(part.text);
          return answer;
        }
        let reasoning = '';
        const stream = client.chat.completions.stream({ ...body, stream_options: { include_usage: true } }, options);
        stream.on('content', (text) => context.onDelta(text));
        stream.on('chunk', (chunk) => {
          const delta = chunk.choices[0]?.delta;
          if (delta && 'reasoning_content' in delta && typeof delta.reasoning_content === 'string') reasoning += delta.reasoning_content;
        });
        return parseChat(await stream.finalChatCompletion(), request, context, reasoning);
      } catch (cause) {
        return err(failureOf(cause));
      }
    },
  };
}
