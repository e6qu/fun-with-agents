// The SDK, policy checks and model picker must address the same destination.
// Only the egress proxy holds keys. Model addresses are persisted in the log.
import { HostName } from '../base/brand.ts';
import type { BrandError } from '../base/brand.ts';
import { err, ok } from '../base/result.ts';
import type { Result } from '../base/result.ts';
import type { ProviderName } from './model.ts';

export const MESSAGE_SOURCES = ['anthropic', 'kimi', 'glm', 'minimax', 'messages'] as const;
export const RESPONSE_SOURCES = ['openai', 'responses'] as const;
export const CHAT_SOURCES = ['qwen', 'bedrock', 'vertex', 'azure', 'chat-completions'] as const;
export const MODEL_SOURCES = [...MESSAGE_SOURCES, ...RESPONSE_SOURCES, ...CHAT_SOURCES] as const;

export interface ModelEndpoint {
  readonly baseUrl: string;
  readonly host: HostName;
  readonly path: string;
  readonly api: 'Messages' | 'Responses' | 'ChatCompletions';
}

export function modelApi(provider: ProviderName): ModelEndpoint['api'] {
  if (MESSAGE_SOURCES.some((name) => name === provider)) return 'Messages';
  if (RESPONSE_SOURCES.some((name) => name === provider)) return 'Responses';
  return 'ChatCompletions';
}

const BASES: Partial<Record<ProviderName, string>> = {
  anthropic: 'https://api.anthropic.com',
  openai: 'https://api.openai.com/v1',
  kimi: 'https://api.kimi.ai/coding',
  glm: 'https://api.z.ai/api/anthropic',
  minimax: 'https://api.minimax.io/anthropic',
};

export function modelEndpoint(provider: ProviderName, baseUrl?: string): Result<ModelEndpoint, BrandError> {
  const invalid = (expected: string) => err({ brand: 'ModelEndpoint', expected, found: provider });
  if ((provider === 'anthropic' || provider === 'openai') && baseUrl !== undefined) {
    return invalid('a direct provider without baseUrl, or messages or responses for a proxy');
  }
  const api = modelApi(provider);
  const supplied = (baseUrl ?? BASES[provider] ?? '').replace(/\/$/, '');
  // The Messages SDK supplies the version segment itself.
  const base = api === 'Messages' ? supplied.replace(/\/v1$/, '') : supplied;
  const match = /^https:\/\/([^/]+)((?:\/[a-zA-Z0-9._~:-]+)*)$/.exec(base);
  const host = HostName.parse(match?.[1] ?? '');
  const prefix = match?.[2] ?? '';
  if (api === 'Messages' && prefix.endsWith('/v1')) return invalid('a single Messages API version segment');
  if (!host.ok || prefix.split('/').some((part) => part === '.' || part === '..')) {
    return invalid('baseUrl with HTTPS, a lowercase DNS host and an optional path, without credentials, parameters or fragments');
  }
  const suffix = api === 'Messages' ? '/v1/messages' : api === 'Responses' ? '/responses' : '/chat/completions';
  if (prefix.endsWith(suffix)) return invalid(`baseUrl without the final ${suffix}`);
  return ok({ api, baseUrl: base, host: host.value, path: prefix + suffix });
}
