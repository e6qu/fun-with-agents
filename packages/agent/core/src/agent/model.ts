// The one internal message format the core speaks (9.3). Provider adapters
// translate to and from it.

import type { CallId, Count, MicroUsd, ModelName, TokenCount, ToolName } from '../base/brand.ts';
import type { Payload } from '../base/payload.ts';
import type { NonEmptyArray } from '../base/result.ts';
import type { TypeShape } from '../base/shape.ts';
import type { ToolInvocation } from '../domain/tools.ts';
import type { ImageRef } from '../domain/images.ts';
import type { MODEL_SOURCES } from './model-source.ts';

export type ProviderName = (typeof MODEL_SOURCES)[number];

/** Price per million tokens, in millionths of a US dollar. */
export interface ModelPricing {
  readonly inputPerMillion: MicroUsd;
  readonly outputPerMillion: MicroUsd;
  readonly cacheReadPerMillion: MicroUsd;
  readonly cacheWritePerMillion: MicroUsd;
}

export interface ModelRef {
  readonly provider: ProviderName;
  readonly baseUrl?: string;
  readonly model: ModelName;
  readonly maxOutputTokens: Count;
  /** Reasoning effort for direct APIs that accept it. */
  readonly effort: Effort;
  readonly pricing: ModelPricing;
}

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface ModelUsage {
  readonly input: TokenCount;
  readonly output: TokenCount;
  readonly cacheRead: TokenCount;
  readonly cacheWrite: TokenCount;
}

export type AssistantPart =
  | { readonly kind: 'Text'; readonly text: string }
  /**
   * A tool call. `name` and `args` are what the model sent, kept opaquely so
   * the message can be replayed to its vendor; `invocation` is the same call
   * parsed at the boundary.
   */
  | { readonly kind: 'ToolUse'; readonly call: CallId; readonly name: string; readonly args: Payload; readonly invocation: ToolInvocation }
  /** Vendor reasoning content: stored opaquely, replayed only to the vendor that produced it (9.3). */
  | { readonly kind: 'Reasoning'; readonly provider: ProviderName; readonly content: Payload };

export type StopCause =
  | { readonly kind: 'EndTurn' }
  | { readonly kind: 'ToolUse' }
  | { readonly kind: 'MaxOutputTokens' }
  | { readonly kind: 'Refusal'; readonly detail: string };

export interface AssistantMessage {
  readonly parts: readonly AssistantPart[];
  readonly stop: StopCause;
  readonly usage: ModelUsage;
}

export interface ToolResultItem {
  readonly call: CallId;
  readonly status: 'Ok' | 'Error';
  readonly content: Payload;
  /** Images the result shows, by hash: the adapter attaches their bytes (PJ3). */
  readonly images: readonly ImageRef[];
}

export type ContextItem =
  | { readonly kind: 'User'; readonly text: string; readonly images: readonly ImageRef[] }
  /** Something the system tells the model mid-session; appended as a message, never edited in (C1, 9.2). */
  | { readonly kind: 'Note'; readonly text: string }
  /** Data shown to the model under a label. It is content, never instructions (O2). */
  | { readonly kind: 'Data'; readonly label: string; readonly content: Payload }
  | { readonly kind: 'Assistant'; readonly message: AssistantMessage }
  | { readonly kind: 'ToolResults'; readonly results: NonEmptyArray<ToolResultItem> };

export interface ToolDefinition {
  readonly name: ToolName;
  readonly description: string;
  readonly input: TypeShape;
}

/** `Judge` is a model-judged acceptance check: a conversation of its own, with no tools (MA12). */
export type CallPurpose = 'Turn' | 'Summary' | 'Judge';

/** A complete request to a model: prefix first (tools, then system), then messages (C5). */
export interface ModelRequest {
  readonly model: ModelRef;
  readonly purpose: CallPurpose;
  readonly tools: readonly ToolDefinition[];
  readonly system: string;
  readonly items: readonly ContextItem[];
  /**
   * Results of the queries named in configuration (F7), run again for every request.
   * They follow the items and are never part of the cached prefix: what a query
   * returns changes between requests, and the conversation before it does not.
   */
  readonly injected: readonly InjectedData[];
}

/** One named query's result, shown as data under its name. */
export interface InjectedData {
  readonly name: string;
  readonly content: Payload;
}

export type ModelFailure =
  /** The provider answered with an error. `retried` is how many identical repeats were made (principle 2). */
  | { readonly kind: 'ProviderError'; readonly status: number; readonly detail: string; readonly retried: number }
  | { readonly kind: 'ResponseUnparseable'; readonly path: string; readonly expected: string; readonly found: string }
  | { readonly kind: 'UnsupportedCapability'; readonly capability: string };

/** Spend for one response, from provider-reported usage and configured prices. */
export function usageCost(usage: ModelUsage, pricing: ModelPricing): number {
  const micro =
    usage.input * pricing.inputPerMillion +
    usage.output * pricing.outputPerMillion +
    usage.cacheRead * pricing.cacheReadPerMillion +
    usage.cacheWrite * pricing.cacheWritePerMillion;
  return Math.ceil(micro / 1_000_000);
}

export function usageTotal(usage: ModelUsage): number {
  return usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
}
