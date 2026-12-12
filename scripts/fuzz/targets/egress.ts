// What the egress proxy reads of the answers it passes on: the usage the edge
// charges a model call by, read from the vendor's body as it streams; the
// redaction of secrets from a body cut anywhere; and a token endpoint's answer.

import { MIN_MINTED_TOKEN_LENGTH, UsageMeter, createRedactorWith, compileSecretPatterns, exchangeToken, isHeaderValue, redactBytesWith, secretPatterns } from '../../../packages/egress/egress/src/index.ts';
import type { EdgeProvider, EdgeTokens, SecretValue } from '../../../packages/egress/egress/src/index.ts';
import { Count, HostName, SecretId } from '../../../packages/agent/core/src/index.ts';
import type { MintedCredential, Option, Result } from '../../../packages/agent/core/src/index.ts';
import { anthropicProvider } from '../../../packages/providers/provider-anthropic/src/index.ts';
import { openaiProvider } from '../../../packages/providers/provider-openai/src/index.ts';
import { bytesInput, holds, same, textInput } from '../harness.ts';
import type { Target } from '../harness.ts';
import { concatBytes, mutateBytes, mutateJson, mutateText, randomJson, randomText } from '../mutate.ts';
import type { Random } from '../random.ts';
import { ANTHROPIC_WORDS, OPENAI_WORDS, anthropicTurn, cut, generateStream, openaiTurn, outcome, requestFor } from './providers.ts';

const encoder = new TextEncoder();

/** The first byte of an input says whose answer it is, and whether it is streamed. */
const KINDS: readonly (readonly [EdgeProvider, boolean])[] = [['anthropic', true], ['openai', true], ['anthropic', false], ['openai', false]];

/** Above this, an answer is too long to read through the SDK in good time as well; the meter alone reads it. */
const CROSS_CHECKED_BYTES = 64 * 1024;

function metered(provider: EdgeProvider, streamed: boolean, pieces: readonly Uint8Array[]): Option<EdgeTokens> {
  const meter = new UsageMeter(provider, streamed);
  for (const piece of pieces) meter.push(piece);
  return meter.end();
}

function finalBody(random: Random, provider: EdgeProvider): Uint8Array {
  const events = provider === 'anthropic' ? anthropicTurn(random) : openaiTurn(random);
  const last = events[events.length - (provider === 'anthropic' ? 2 : 1)];
  const usage = provider === 'anthropic' ? { input_tokens: random.between(0, 5000), output_tokens: random.between(0, 5000), cache_read_input_tokens: null } : (Reflect.get(Reflect.get(last as object, 'response') as object, 'usage') as unknown);
  const body = { id: 'x', type: 'message', usage, output: [], content: [] };
  return encoder.encode(random.chance(0.6) ? JSON.stringify(body) : JSON.stringify(mutateJson(random, body, provider === 'anthropic' ? ANTHROPIC_WORDS : OPENAI_WORDS)) ?? 'null');
}

/** One line, longer than any answer has, in the pieces a slow server sends. */
function longLine(random: Random): Uint8Array {
  return encoder.encode(`data: {"type":"message_delta","text":"${'a'.repeat(random.between(200_000, 1_000_000))}"}`);
}

/**
 * Any body gives counts or none, never a throw, and the same however it is cut;
 * the counts are whole and not negative. Where the vendor's own SDK reads the
 * same stream to a message, the edge charges the counts that message has, or
 * charges its bound when it cannot read them: never other counts.
 */
const usage: Target = {
  name: 'egress.usage',
  about: "the usage the edge reads from a model vendor's answer as it streams past",
  generate: (random) => {
    const kind = random.below(KINDS.length);
    const [provider, streamed] = KINDS[kind] ?? KINDS[0]!;
    const body = random.weighted<() => Uint8Array>([
      [12, () => (streamed ? generateStream(random, provider === 'anthropic' ? anthropicTurn(random) : openaiTurn(random), provider === 'anthropic' ? ANTHROPIC_WORDS : OPENAI_WORDS) : finalBody(random, provider))],
      [1, () => longLine(random)],
    ])();
    return concatBytes([Uint8Array.of(kind), body]);
  },
  check: async (input) => {
    const bytes = bytesInput(input);
    const kind = KINDS[bytes[0] ?? 0];
    if (kind === undefined) return;
    const [provider, streamed] = kind;
    const body = bytes.subarray(1);
    const whole = metered(provider, streamed, [body]);
    const pieced = metered(provider, streamed, cut(body));
    holds(same(whole, pieced), () => `the edge reads ${JSON.stringify(whole)} from the whole body and ${JSON.stringify(pieced)} from it in pieces`);
    if (whole.kind === 'None') return;
    const tokens = whole.value;
    holds([tokens.input, tokens.output, tokens.cacheRead, tokens.cacheWrite].every((count) => Number.isSafeInteger(count) && count >= 0), () => `counts that are not token counts: ${JSON.stringify(tokens)}`);
    if (!streamed || body.length > CROSS_CHECKED_BYTES) return;
    const read = await outcome(provider === 'anthropic' ? anthropicProvider() : openaiProvider(), requestFor(provider), [body]);
    if (!read.result.ok) return;
    const { usage: recorded } = read.result.value;
    holds(same(tokens, { input: recorded.input, output: recorded.output, cacheRead: recorded.cacheRead, cacheWrite: recorded.cacheWrite }), () => `the edge charges ${JSON.stringify(tokens)}, the session records ${JSON.stringify(recorded)}`);
  },
};

const SECRET_PIECES = ['s3cr3t', 'tok', 'tok_', 'en', 'a', 'aa', ' ', '+', '/', '=', '%', '"', '\\', 'é', '🔑', '\n', '\0', '[REDACTED:', ']'];

function secretValue(random: Random): string {
  let out = '';
  for (let i = random.size(1, 8); i > 0; i--) out += random.pick(SECRET_PIECES);
  return out;
}

/** Text that holds the secrets, and the forms each is found in, cut short or run together. */
function redactable(random: Random, secrets: readonly SecretValue[]): Uint8Array {
  const forms = secrets.flatMap((secret) => secretPatterns(secret).map((pattern) => pattern.bytes));
  const parts: Uint8Array[] = [];
  for (let i = random.size(2, 40); i > 0; i--) {
    const form = forms.length === 0 ? undefined : random.pick(forms);
    parts.push(
      random.weighted<() => Uint8Array>([
        [4, () => form ?? encoder.encode('x')],
        [2, () => (form === undefined ? encoder.encode('y') : form.subarray(0, random.below(form.length + 1)))],
        [3, () => encoder.encode(randomText(random, random.size(1, 30)))],
        [1, () => encoder.encode(random.pick(SECRET_PIECES))],
      ])(),
    );
  }
  const text = concatBytes(parts);
  return random.chance(0.2) ? mutateBytes(random, text) : text;
}

/**
 * Any body, cut anywhere, is redacted to the same bytes, with the same count,
 * as the whole body at once, and the redactor never holds back as much as its
 * longest pattern.
 */
const redact: Target = {
  name: 'egress.redact',
  about: 'the streaming redaction of secrets from a body cut at any byte',
  generate: (random) => {
    const secrets = Array.from({ length: random.size(1, 4) }, (_, i) => ({ id: must(SecretId.parse(`s${i}`)), value: secretValue(random) }));
    return concatBytes([encoder.encode(`${JSON.stringify(secrets.map((secret) => secret.value))}\n`), redactable(random, secrets)]);
  },
  check: (input) => {
    const bytes = bytesInput(input);
    const newline = bytes.indexOf(0x0a);
    if (newline < 0) return;
    let values: unknown;
    try {
      values = JSON.parse(new TextDecoder().decode(bytes.subarray(0, newline)));
    } catch {
      return;
    }
    if (!Array.isArray(values) || !values.every((value) => typeof value === 'string')) return;
    const patterns = compileSecretPatterns(values.map((value: string, i) => ({ id: must(SecretId.parse(`s${i}`)), value })));
    const body = bytes.subarray(newline + 1);
    const whole = redactBytesWith(patterns, body);
    let redactor = createRedactorWith(patterns);
    const out: Uint8Array[] = [];
    let redactions = 0;
    for (const piece of cut(body)) {
      const step = redactor.push(piece);
      out.push(step.output);
      redactions += step.redactions;
      redactor = step.next;
      holds(redactor.held === 0 || redactor.held < patterns.longest, () => `the redactor holds ${redactor.held} bytes back, with patterns of at most ${patterns.longest}`);
    }
    const last = redactor.end();
    out.push(last.output);
    redactions += last.redactions;
    const streamed = concatBytes(out);
    holds(same(streamed, whole.bytes) && redactions === whole.redactions, () => `redacted in pieces (${redactions}): ${JSON.stringify(new TextDecoder().decode(streamed))}; whole (${whole.redactions}): ${JSON.stringify(new TextDecoder().decode(whole.bytes))}`);
  },
};

function must<T>(parsed: Result<T, unknown>): T {
  if (!parsed.ok) throw new Error('a fixed value of the fuzz target does not parse');
  return parsed.value;
}

const GITHUB: MintedCredential = {
  kind: 'GitHubAppInstallation',
  id: must(SecretId.parse('gh')),
  apiHost: must(HostName.parse('api.github.com')),
  appId: '1',
  installationId: '2',
  privateKey: must(SecretId.parse('key')),
  repositories: ['a'],
  permissions: [{ name: 'contents', access: 'read' }],
  handOut: { kind: 'Never' },
};

const OAUTH: MintedCredential = {
  kind: 'OAuthClientCredentials',
  id: must(SecretId.parse('oauth')),
  tokenUrl: { host: must(HostName.parse('auth.example.com')), path: '/token', query: '' },
  clientId: 'c',
  clientSecret: must(SecretId.parse('secret')),
  clientAuthentication: 'Basic',
  scopes: [],
  unstatedLifetimeMs: must(Count.parse(3_600_000)),
  handOut: { kind: 'Never' },
};

const CHATGPT: MintedCredential = {
  kind: 'ChatGptSignIn',
  id: must(SecretId.parse('chatgpt')),
  clientId: 'oaiapp_0123456789',
  signIn: must(SecretId.parse('chatgpt-sign-in')),
  handOut: { kind: 'Never' },
};

const RECEIVED_AT = 1_800_000_000_000;

const TOKEN_WORDS = ['refresh_token', 'scope', 'resource.invoke chatgpt.tokens.use.direct', 'resource.invoke', 'invalid_grant', 'token', 'access_token', 'expires_at', 'expires_in', 'error', 'invalid_client', 'token_type', 'Bearer', '2027-01-01T00:00:00Z', '3600', 'ghs_0123456789abcdefghij'];

function tokenAnswer(random: Random, github: boolean): unknown {
  const token = random.weighted([[6, 'ghs_0123456789abcdefghij'], [1, 'short'], [1, 'a\r\nb0123456789abcdef'], [1, 'é'.repeat(20)]]);
  const expiry = random.weighted<() => unknown>([
    [4, () => (github ? '2027-01-01T00:00:00Z' : 3600)],
    [1, () => random.pick(['2020-01-01T00:00:00Z', '+275760-09-13T00:00:00.000Z', '0', 'x', '3600', '9999999999'])],
    [2, () => random.pick([0, -1, 1.5, 2 ** 53, 2 ** 53 - 1, 1e308, 9_999_999_999, Number.MAX_SAFE_INTEGER])],
  ])();
  if (github) return { token, expires_at: expiry, permissions: {} };
  const scope = random.chance(0.5) ? { scope: random.pick(['openid offline_access resource.invoke chatgpt.tokens.use.direct', 'openid', 'resource.invoke', '']), refresh_token: random.chance(0.8) ? token : random.pick(['', 'short', 7]) } : {};
  return { access_token: token, token_type: 'Bearer', expires_in: expiry, error: random.chance(0.2) ? random.pick(['invalid_client', 'invalid_grant', 'Bad Code', 'x'.repeat(80)]) : undefined, ...scope };
}

/**
 * Any answer gives a token or a reason, never a throw. A token is long enough
 * to be looked for, can be carried in a header, and expires after it arrived,
 * at a time in whole milliseconds that the relay protocol can carry.
 */
const exchange: Target = {
  name: 'egress.exchange',
  about: "a token endpoint's answer to the proxy",
  generate: (random) => {
    const kind = random.pick(['github', 'oauth', 'chatgpt'] as const);
    const github = kind === 'github';
    const status = random.weighted([[8, github ? 201 : 200], [1, random.pick([200, 201, 401, 403, 404, 422, 500])]]);
    const answer = tokenAnswer(random, github);
    const body = random.weighted<() => string>([
      [4, () => JSON.stringify(answer)],
      [3, () => JSON.stringify(mutateJson(random, answer, TOKEN_WORDS)) ?? 'null'],
      [2, () => mutateText(random, JSON.stringify(answer), TOKEN_WORDS.map((word) => JSON.stringify(word)))],
      [1, () => JSON.stringify(randomJson(random, 3)) ?? 'null'],
    ])();
    return `${kind} ${status}\n${body}`;
  },
  check: (input) => {
    const text = textInput(input);
    const match = /^(github|oauth|chatgpt) (\d{1,3})\n/.exec(text);
    if (match === null) return;
    const answered = exchangeToken(match[1] === 'github' ? GITHUB : match[1] === 'chatgpt' ? CHATGPT : OAUTH, Number(match[2]), encoder.encode(text.slice(match[0].length)), RECEIVED_AT);
    if (!answered.ok) {
      holds(typeof answered.error === 'string', () => `a refusal that is not a reason: ${String(answered.error)}`);
      return;
    }
    const token = answered.value.token;
    const next = answered.value.nextInput;
    holds(match[1] === 'chatgpt' || next.kind === 'None', () => 'a credential whose input is never replaced was given a replacement');
    if (next.kind === 'Some') holds(next.value.length >= MIN_MINTED_TOKEN_LENGTH && isHeaderValue(next.value), () => `a replacement that cannot be looked for: ${JSON.stringify(next.value)}`);
    holds(token.value.length >= MIN_MINTED_TOKEN_LENGTH && isHeaderValue(token.value), () => `a token that cannot be carried or looked for: ${JSON.stringify(token.value)}`);
    holds(Number.isSafeInteger(token.expiresAt) && token.expiresAt > RECEIVED_AT, () => `a token that expires at ${token.expiresAt}, received at ${RECEIVED_AT}`);
  },
};

export const egressTargets: readonly Target[] = [usage, redact, exchange];
