// What a model call through `fwa egress serve` cost (29.4, E9). The proxy
// sees the vendor's response go past, never the vendor SDK that reads it, so
// the token counts are read here, at the edge, from the body as it streams:
// the usage object of a JSON answer, or the events of a streamed one that
// carry it.
//
// A call whose counts cannot be read (the stream was cut, the body is not what
// the vendor documents) is charged an upper bound instead, so a budget is
// never undercounted: every byte of the request as an input token at the
// dearest input price, and the request's own output limit as output tokens.

import { MicroUsd, none, some } from '@fwa/core';
import type { ModelPricing, Option } from '@fwa/core';

export type EdgeProvider = 'anthropic' | 'openai';

/** Token counts as the session's model usage has them: input excludes what was read from the cache. */
export interface EdgeTokens {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
}

function micro(amount: number): MicroUsd {
  const parsed = MicroUsd.parse(amount);
  if (parsed.ok) return parsed.value;
  // Counts and prices are whole and not negative, so their cost is; a request that overflows it is not priced.
  throw new Error(`a spend of ${amount} micro-dollars is not a whole number that can be counted`);
}

/** Nothing spent. */
export const NO_SPEND: MicroUsd = micro(0);

/** Micro-dollars for `tokens` at `pricing`, rounded up, as `usageCost` does for the session's own calls. */
export function edgeSpend(tokens: EdgeTokens, pricing: ModelPricing): MicroUsd {
  const cost = tokens.input * pricing.inputPerMillion + tokens.output * pricing.outputPerMillion + tokens.cacheRead * pricing.cacheReadPerMillion + tokens.cacheWrite * pricing.cacheWritePerMillion;
  return micro(Math.ceil(cost / 1_000_000));
}

/** The most a call can cost: see the head of this file. */
export function edgeSpendBound(requestBytes: number, maxOutputTokens: number, pricing: ModelPricing): MicroUsd {
  const dearestInput = Math.max(pricing.inputPerMillion, pricing.cacheWritePerMillion, pricing.cacheReadPerMillion);
  return micro(Math.ceil((requestBytes * dearestInput + maxOutputTokens * pricing.outputPerMillion) / 1_000_000));
}

type Bag = { readonly [key: string]: unknown };

function isBag(input: unknown): input is Bag {
  return typeof input === 'object' && input !== null && !Array.isArray(input);
}

function count(input: unknown): number | undefined {
  return typeof input === 'number' && Number.isSafeInteger(input) && input >= 0 ? input : undefined;
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The fields of a Messages API `usage` object that are present; Anthropic's streamed counts are cumulative. */
function anthropicCounts(usage: unknown): Partial<EdgeTokens> {
  if (!isBag(usage)) return {};
  const out: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number } = {};
  const input = count(usage['input_tokens']);
  const output = count(usage['output_tokens']);
  const cacheRead = count(usage['cache_read_input_tokens']);
  const cacheWrite = count(usage['cache_creation_input_tokens']);
  if (input !== undefined) out.input = input;
  if (output !== undefined) out.output = output;
  if (cacheRead !== undefined) out.cacheRead = cacheRead;
  if (cacheWrite !== undefined) out.cacheWrite = cacheWrite;
  return out;
}

/**
 * A Responses API `usage` object: its input count includes the tokens read
 * from the cache and those written to it, which are priced apart. Either is
 * left out where there were none.
 */
function openaiTokens(usage: unknown): Option<EdgeTokens> {
  if (!isBag(usage)) return none;
  const input = count(usage['input_tokens']);
  const output = count(usage['output_tokens']);
  const details = usage['input_tokens_details'];
  const cached = isBag(details) ? (count(details['cached_tokens']) ?? 0) : 0;
  const written = isBag(details) ? (count(details['cache_write_tokens']) ?? 0) : 0;
  if (input === undefined || output === undefined || cached + written > input) return none;
  return some({ input: input - cached - written, output, cacheRead: cached, cacheWrite: written });
}

function complete(counts: Partial<EdgeTokens>): Option<EdgeTokens> {
  if (counts.input === undefined || counts.output === undefined) return none;
  return some({ input: counts.input, output: counts.output, cacheRead: counts.cacheRead ?? 0, cacheWrite: counts.cacheWrite ?? 0 });
}

/**
 * Reads the usage out of one response body, fed to it as it goes past.
 * `streamed` is whether the body is server-sent events.
 */
export class UsageMeter {
  private readonly provider: EdgeProvider;
  private readonly streamed: boolean;
  private readonly decoder = new TextDecoder();
  private buffer = '';
  /** Anthropic's counts so far: message_start gives them all, each message_delta updates them. */
  private counts: Partial<EdgeTokens> = {};
  /** Whether the event that ends a streamed message, with its final counts, has been seen. */
  private ended = false;
  private found: Option<EdgeTokens> = none;

  constructor(provider: EdgeProvider, streamed: boolean) {
    this.provider = provider;
    this.streamed = streamed;
  }

  push(bytes: Uint8Array): void {
    const text = this.decoder.decode(bytes, { stream: true });
    if (!this.streamed) {
      this.buffer += text;
      return;
    }
    // Only the new text is searched for line ends: a line that arrives in many pieces is not searched again for each.
    let start = 0;
    for (let end = text.indexOf('\n'); end >= 0; end = text.indexOf('\n', start)) {
      const line = this.buffer + text.slice(start, end);
      this.buffer = '';
      this.line(line.replace(/\r$/, ''));
      start = end + 1;
    }
    this.buffer += text.slice(start);
  }

  /** The counts of the whole call, or none when the body did not say them. */
  end(): Option<EdgeTokens> {
    this.buffer += this.decoder.decode();
    if (!this.streamed) return this.whole(parsed(this.buffer));
    if (this.buffer !== '') this.line(this.buffer);
    this.buffer = '';
    if (this.provider === 'anthropic') return this.ended ? complete(this.counts) : none;
    return this.found;
  }

  private whole(body: unknown): Option<EdgeTokens> {
    if (!isBag(body)) return none;
    return this.provider === 'anthropic' ? complete(anthropicCounts(body['usage'])) : openaiTokens(body['usage']);
  }

  /** One line of server-sent events. Only `data:` lines carry anything; each is one JSON event in both APIs. */
  private line(line: string): void {
    if (!line.startsWith('data:')) return;
    const event = parsed(line.slice('data:'.length).trim());
    if (!isBag(event)) return;
    const type = event['type'];
    if (this.provider === 'anthropic') {
      if (type === 'message_start' && isBag(event['message'])) this.counts = { ...this.counts, ...anthropicCounts(event['message']['usage']) };
      else if (type === 'message_delta') {
        this.counts = { ...this.counts, ...anthropicCounts(event['usage']) };
        this.ended = true;
      }
      return;
    }
    // A response that ended, however it ended, says what it used.
    if ((type === 'response.completed' || type === 'response.incomplete' || type === 'response.failed') && isBag(event['response'])) {
      this.found = openaiTokens(event['response']['usage']);
    }
  }
}
