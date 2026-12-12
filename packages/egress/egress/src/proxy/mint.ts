// Minted credentials (design 24.3): the tokens the proxy obtains itself, from
// secrets only it reads, and renews before they expire. A host makes one mint
// for its process and gives it to every proxy it makes, so that a token is
// asked for once and used until it is due for renewal, by every request and,
// in a relay, by every call.
//
// The mint holds tokens and nothing else: the secrets they are minted from are
// read by the proxy, for each logical request, and passed in. The one
// exception is an input the token endpoint replaces as it is used (a ChatGPT
// sign-in's refresh token): the mint keeps the replacement with the host's
// `keep`, and uses it for a request that still carries one it replaced, since
// sending a replaced refresh token again may end the sign-in.

import { absurd, concatBytes, err, fromBase64, ok, toBase64, utf8Encode } from '@fwa/core';
import type { EgressDisposition, MintedCredential, Result, SecretId } from '@fwa/core';
import { formatHttpsUrl, headersSize } from '../pure/index.ts';
import type { SecretValue } from '../pure/index.ts';
import { EXCHANGE_RESPONSE_LIMIT, MIN_MINTED_TOKEN_LENGTH, exchangeRequest, exchangeToken } from './exchange.ts';
import type { ExchangeRequest, MintedToken } from './exchange.ts';
import type { Transport } from './transport.ts';

/** How long before its expiry a token is renewed, at most: half its life, for a token that lives less than twice this. */
export const RENEW_BEFORE_MS = 300_000;
/**
 * How long a token must have been held before a 401 to it makes the next
 * request mint another. A token refused within this of being minted is
 * refused for a reason a new one shares (the installation, the client, its
 * permissions), and every request would otherwise mint one, each live at the
 * upstream for its hour.
 */
export const REMINT_AFTER_REFUSAL_MS = 60_000;

/**
 * What a caller of `token` is told of the request for a new token, when its
 * call is the one that makes it: `sending` just before it goes, and `ended`
 * once it has, with what came of it. Its records are made from these (E8).
 */
export interface ExchangeWatch {
  readonly sending: (request: ExchangeRequest, input: SecretId) => void;
  readonly ended: (exchange: Exchange) => void;
}

/** The proxy's own request for a token, as it went. */
export interface Exchange {
  readonly request: ExchangeRequest;
  /** The secret of the store the request carried, as itself or as the signature it made. */
  readonly input: SecretId;
  readonly disposition: EgressDisposition;
  readonly responseBytes: number;
}

export interface CredentialMint {
  /**
   * The credential's token: the one held, while it is not due for renewal, or
   * a new one. `input` is the value of the credential's input secret.
   * `watch` is told of the request for a new token when this call is the one
   * that makes it; a call that waits for one already being made is told
   * nothing. Never rejects: why there is no token is the error.
   */
  readonly token: (credential: MintedCredential, input: string, watch: ExchangeWatch, signal: AbortSignal) => Promise<Result<MintedToken, string>>;
  /**
   * The token stopped working before its time (the upstream answered 401 to
   * it): the next call gets a new one, unless it was minted less than
   * `REMINT_AFTER_REFUSAL_MS` ago.
   */
  readonly invalidate: (credential: MintedCredential, value: string) => void;
  /**
   * Every token minted that has not expired, renewed or not, by the id of its
   * credential: the proxy looks for them in what is sent and redacts them in
   * what comes back, as it does a stored secret's value.
   */
  readonly held: () => readonly SecretValue[];
  /**
   * Tokens handed out that this mint did not make, or no longer holds (E4.2),
   * whose seals the proxy has checked: each is held, and so looked for and
   * redacted, until it expires, as if this mint had made it. None is used: a
   * request gets a token of its own.
   */
  readonly remember: (handed: readonly HandedOutToken[]) => void;
  /** The clock tokens are timed by, in milliseconds since the epoch. */
  readonly now: () => number;
}

/** A token handed out to an agent (24.3), as the log of the call that asked for it records it. */
export interface HandedOutToken {
  readonly credential: SecretId;
  readonly value: string;
  /** Milliseconds since the epoch. */
  readonly expiresAt: number;
  /** The seal of the proxy that handed it out, over the three above (`seal.ts`). */
  readonly seal: string;
}

/**
 * Keeps the value that replaces a credential's input secret where the host
 * reads that secret from, before the token minted with it is used. A host
 * that keeps no such secret refuses (`keepNowhere`).
 */
export type KeepInput = (input: SecretId, value: string) => Promise<Result<void, string>>;

/** For a host whose secret store cannot be written: no credential whose input is replaced can be used there. */
export const keepNowhere: KeepInput = (input) =>
  Promise.resolve(err(`this host cannot keep the renewed value of secret ${input}; a sign-in is kept only by the Node host (secrets.signIns)`));

/** Every option is required; nothing has a default (principle 3). */
export interface CredentialMintOptions {
  /** The network, as the proxy's own transport reaches it. */
  readonly transport: Transport;
  /** Milliseconds since the epoch. */
  readonly now: () => number;
  readonly keep: KeepInput;
}

/** A refresh token is held, to be looked for and redacted, as long as the process runs. */
const REPLACED_INPUT_HELD_UNTIL = Number.MAX_SAFE_INTEGER;

/** The inputs a credential's token endpoint has replaced, in this process. */
interface Replaced {
  /** The latest value, which the host was asked to keep. */
  readonly latest: string;
  /** Every value it replaced: a request that read one of these from the store before the host kept the latest uses the latest. */
  readonly spent: readonly string[];
}

interface Held {
  readonly id: SecretId;
  readonly token: MintedToken;
  /** When it is due for renewal. */
  readonly renewAt: number;
  /** When it arrived. */
  readonly mintedAt: number;
}

interface Minting {
  readonly done: Promise<Minted>;
}

type Minted = { readonly kind: 'Minted'; readonly token: Held } | { readonly kind: 'Failed'; readonly detail: string; readonly cancelled: boolean };

function base64Url(bytes: Uint8Array): string {
  return toBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** The length of a DER element, encoded. */
function derLength(length: number): Uint8Array {
  if (length < 0x80) return Uint8Array.of(length);
  const bytes: number[] = [];
  for (let rest = length; rest > 0; rest = Math.floor(rest / 256)) bytes.unshift(rest % 256);
  return Uint8Array.of(0x80 | bytes.length, ...bytes);
}

function derElement(tag: number, content: Uint8Array): Uint8Array {
  return concatBytes([Uint8Array.of(tag), derLength(content.length), content]);
}

/** INTEGER 0, then the AlgorithmIdentifier of rsaEncryption (1.2.840.113549.1.1.1) with NULL parameters. */
const PKCS8_RSA_PREFIX = Uint8Array.of(0x02, 0x01, 0x00, 0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00);

/**
 * The PKCS #8 form of a private key in PEM, which is what WebCrypto imports.
 * GitHub gives an App's key as PKCS #1 (`RSA PRIVATE KEY`); it is wrapped as
 * RFC 5208 says, an RSA key being the PKCS #1 structure inside.
 */
export function pkcs8Of(pem: string): Result<Uint8Array, string> {
  const found = /-----BEGIN (RSA PRIVATE KEY|PRIVATE KEY)-----([A-Za-z0-9+/=\s]+)-----END \1-----/.exec(pem);
  if (found === null) return err('the private key is not an RSA private key in PEM');
  const decoded = fromBase64((found[2] ?? '').replace(/\s+/g, ''));
  if (decoded.kind !== 'Bytes') return err('the private key\'s PEM does not hold base64');
  if (found[1] === 'PRIVATE KEY') return ok(decoded.bytes);
  return ok(derElement(0x30, concatBytes([PKCS8_RSA_PREFIX, derElement(0x04, decoded.bytes)])));
}

/**
 * The JSON Web Token a GitHub App authenticates with: RS256, issued a minute
 * in the past for clocks that differ, and expiring in nine minutes, inside
 * the ten GitHub allows. The App's numeric ID is written as a number, its
 * client ID as a string.
 */
export async function gitHubAppAssertion(appId: string, privateKey: string, nowMs: number): Promise<Result<string, string>> {
  const der = pkcs8Of(privateKey);
  if (!der.ok) return der;
  let key: CryptoKey;
  try {
    key = await crypto.subtle.importKey('pkcs8', new Uint8Array(der.value), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  } catch (cause) {
    // Either the key is not an RSA key, or this runtime's WebCrypto cannot import one as PKCS #8.
    return err(`WebCrypto here did not take the private key as a PKCS #8 RSA key: ${cause instanceof Error ? cause.message : 'no reason given'}`);
  }
  const issued = Math.floor(nowMs / 1000);
  const numeric = /^[1-9][0-9]*$/.test(appId) && Number.isSafeInteger(Number(appId));
  const header = base64Url(utf8Encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));
  const payload = base64Url(utf8Encode(JSON.stringify({ iat: issued - 60, exp: issued + 540, iss: numeric ? Number(appId) : appId })));
  const signature = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new Uint8Array(utf8Encode(`${header}.${payload}`))));
  return ok(`${header}.${payload}.${base64Url(signature)}`);
}

function inputOf(credential: MintedCredential): SecretId {
  switch (credential.kind) {
    case 'GitHubAppInstallation':
      return credential.privateKey;
    case 'OAuthClientCredentials':
      return credential.clientSecret;
    case 'ChatGptSignIn':
      return credential.signIn;
    default:
      return absurd(credential);
  }
}

function describeFailure(cause: unknown): string {
  if (!(cause instanceof Error)) return 'the transport failed without an error';
  return cause.cause instanceof Error ? `${cause.message}: ${cause.cause.message}` : cause.message;
}

/** `promise`, or `undefined` once `signal` is aborted, whichever is first. */
function until<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  if (signal.aborted) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const aborted = (): void => {
      resolve(undefined);
    };
    signal.addEventListener('abort', aborted, { once: true });
    void promise.then((value) => {
      signal.removeEventListener('abort', aborted);
      resolve(value);
    });
  });
}

const CANCELLED = 'the request was cancelled before the token arrived';

export function createCredentialMint(options: CredentialMintOptions): CredentialMint {
  /** Keyed by the credential as configured, so that two configurations that share an id do not share a token. */
  const current = new Map<string, Held>();
  const minting = new Map<string, Minting>();
  /** Every token minted, or remembered, that may not have expired: what `held` gives. */
  let held: { readonly id: SecretId; readonly token: MintedToken }[] = [];
  const keyOf = (credential: MintedCredential): string => JSON.stringify(credential);
  const replaced = new Map<string, Replaced>();

  const mintNow = async (credential: MintedCredential, given: string, watch: ExchangeWatch, signal: AbortSignal): Promise<Minted> => {
    const key = keyOf(credential);
    const before = replaced.get(key);
    const input = before !== undefined && before.spent.includes(given) ? before.latest : given;
    const assertion = credential.kind === 'GitHubAppInstallation' ? await gitHubAppAssertion(credential.appId, input, options.now()) : ok('');
    if (!assertion.ok) return { kind: 'Failed', detail: assertion.error, cancelled: false };
    const request = exchangeRequest(credential, input, assertion.value);
    const exchanged = (disposition: EgressDisposition, responseBytes: number): void => {
      watch.ended({ request, input: inputOf(credential), disposition, responseBytes });
    };
    watch.sending(request, inputOf(credential));
    let response: Awaited<ReturnType<Transport>>;
    try {
      response = await options.transport({ url: formatHttpsUrl(request.url), method: request.method, headers: request.headers, body: request.body, signal });
    } catch (cause) {
      const detail = describeFailure(cause);
      exchanged({ kind: 'TransportFailed', detail }, 0);
      return { kind: 'Failed', detail: signal.aborted ? CANCELLED : `the token endpoint could not be reached: ${detail}`, cancelled: signal.aborted };
    }
    let responseBytes = headersSize(response.headers);
    const parts: Uint8Array[] = [];
    const reader = response.body.getReader();
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        responseBytes += chunk.value.length;
        if (responseBytes > EXCHANGE_RESPONSE_LIMIT) {
          await reader.cancel().catch(() => undefined);
          exchanged({ kind: 'Sent', status: response.status }, responseBytes);
          return { kind: 'Failed', detail: `the token endpoint's answer is larger than ${String(EXCHANGE_RESPONSE_LIMIT)} bytes`, cancelled: false };
        }
        parts.push(chunk.value);
      }
    } catch (cause) {
      const detail = describeFailure(cause);
      exchanged({ kind: 'TransportFailed', detail }, responseBytes);
      return { kind: 'Failed', detail: signal.aborted ? CANCELLED : `the token endpoint's answer was cut short: ${detail}`, cancelled: signal.aborted };
    }
    exchanged({ kind: 'Sent', status: response.status }, responseBytes);
    const receivedAt = options.now();
    const answer = exchangeToken(credential, response.status, concatBytes(parts), receivedAt);
    if (!answer.ok) return { kind: 'Failed', detail: answer.error, cancelled: false };
    const next = answer.value.nextInput;
    if (next.kind === 'Some' && next.value !== input) {
      // The input sent is spent from here on, whether or not the host keeps its replacement.
      replaced.set(key, { latest: next.value, spent: [...(before?.spent ?? []), input] });
      held.push({ id: inputOf(credential), token: { value: next.value, expiresAt: REPLACED_INPUT_HELD_UNTIL } });
      const kept = await options.keep(inputOf(credential), next.value);
      if (!kept.ok) return { kind: 'Failed', detail: `the token endpoint replaced secret ${inputOf(credential)}, and the replacement could not be kept: ${kept.error}`, cancelled: false };
    }
    const token = answer.value.token;
    const life = token.expiresAt - receivedAt;
    return { kind: 'Minted', token: { id: credential.id, token, renewAt: token.expiresAt - Math.min(RENEW_BEFORE_MS, life / 2), mintedAt: receivedAt } };
  };

  const token: CredentialMint['token'] = async (credential, input, watch, signal) => {
    const key = keyOf(credential);
    for (;;) {
      if (signal.aborted) return err(CANCELLED);
      const fresh = current.get(key);
      if (fresh !== undefined && options.now() < fresh.renewAt) return ok(fresh.token);
      const pending = minting.get(key);
      if (pending !== undefined) {
        const minted = await until(pending.done, signal);
        if (minted === undefined) return err(CANCELLED);
        if (minted.kind === 'Minted') return ok(minted.token.token);
        // The call that asked gave up waiting; this one has not, so it asks again.
        if (minted.cancelled) continue;
        return err(minted.detail);
      }
      const done = mintNow(credential, input, watch, signal).then((minted) => {
        minting.delete(key);
        if (minted.kind === 'Minted') {
          current.set(key, minted.token);
          held.push(minted.token);
        }
        return minted;
      });
      minting.set(key, { done });
      const minted = await done;
      return minted.kind === 'Minted' ? ok(minted.token.token) : err(minted.detail);
    }
  };

  return {
    token,
    invalidate: (credential, value) => {
      const key = keyOf(credential);
      const held = current.get(key);
      if (held?.token.value === value && options.now() - held.mintedAt >= REMINT_AFTER_REFUSAL_MS) current.delete(key);
    },
    held: () => {
      const now = options.now();
      held = held.filter((entry) => entry.token.expiresAt > now);
      return held.map((entry) => ({ id: entry.id, value: entry.token.value }));
    },
    remember: (handed) => {
      const now = options.now();
      for (const token of handed) {
        // One shorter than a token is ever taken would be found in text that merely holds it.
        if (token.expiresAt <= now || token.value.length < MIN_MINTED_TOKEN_LENGTH || held.some((entry) => entry.token.value === token.value)) continue;
        held.push({ id: token.credential, token: { value: token.value, expiresAt: token.expiresAt } });
      }
    },
    now: options.now,
  };
}
