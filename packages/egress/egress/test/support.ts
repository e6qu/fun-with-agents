// Shared fixtures for the egress tests. No network: the transport is a fake.

import { Count, EffectId, err, HostName, MicroUsd, ok, RoleName, SecretId, textPayload, utf8Decode, utf8Encode } from '@fwa/core';
import type {
  EgressBudget,
  EgressCaller,
  EgressParameters,
  EgressRequest,
  EgressRule,
  HttpHeader,
  HttpMethod,
  HttpsUrl,
  NonEmptyArray,
  Result,
  SecretBinding,
} from '@fwa/core';
import { parseHttpsUrl } from '../src/index.ts';
import type { CredentialMint, EgressUsageSnapshot, Secrets, Transport, TransportRequest, TransportResponse } from '../src/index.ts';

function must<T, E>(result: Result<T, E>, what: string): T {
  if (result.ok) return result.value;
  throw new Error(`fixture is not ${what}: ${JSON.stringify(result.error)}`);
}

export const role = (text: string): RoleName => must(RoleName.parse(text), 'a role');
export const host = (text: string): HostName => must(HostName.parse(text), 'a host');
export const secretId = (text: string): SecretId => must(SecretId.parse(text), 'a secret id');
export const count = (value: number): Count => must(Count.parse(value), 'a count');
export const microUsd = (value: number): MicroUsd => must(MicroUsd.parse(value), 'an amount');
export const url = (text: string): HttpsUrl => must(parseHttpsUrl(text), 'an https url');

export const caller: EgressCaller = { kind: 'Tool', effect: must(EffectId.parse('main#1'), 'an effect id') };

export const CODER = role('coder');
export const REVIEWER = role('reviewer');

export const GITHUB_TOKEN = 'ghp_T0kenValue-With+Odd/Chars=9431xyz';
export const MODEL_KEY = 'sk-model-0123456789abcdefABCDEF';
export const GITHUB = secretId('github-token');
export const MODEL = secretId('model-key');

export const ALL_SECRETS = [
  { id: GITHUB, value: GITHUB_TOKEN },
  { id: MODEL, value: MODEL_KEY },
];

export function rule(
  id: string,
  hostName: string,
  methods: NonEmptyArray<HttpMethod>,
  pathPrefix: string,
  roles: NonEmptyArray<string> = ['coder'],
): EgressRule {
  const [first, ...rest] = roles;
  return { id, roles: [role(first), ...rest.map(role)], host: host(hostName), methods, path: { kind: 'Prefix', prefix: pathPrefix } };
}

export const budget = (requests: number, bytes: number, spend: number): EgressBudget => ({
  requests: count(requests),
  bytes: count(bytes),
  spend: microUsd(spend),
});

const WIDE = budget(1000, 10_000_000, 1_000_000);

export const githubBinding: SecretBinding = {
  secret: GITHUB,
  hosts: [host('api.github.com')],
  requests: { kind: 'Every' },
  attach: { kind: 'Header', header: 'Authorization', prefix: 'Bearer ' },
  roles: [CODER],
};

export const modelBinding: SecretBinding = {
  secret: MODEL,
  hosts: [host('api.model.example')],
  requests: { kind: 'Every' },
  attach: { kind: 'Header', header: 'x-api-key', prefix: '' },
  roles: [CODER],
};

export function parameters(overrides: Partial<EgressParameters> = {}): EgressParameters {
  return {
    rules: [
      rule('github-repo', 'api.github.com', ['GET', 'POST'], '/repos/acme/app'),
      rule('model', 'api.model.example', ['POST'], '/v1/messages'),
      rule('docs', 'docs.example.com', ['GET'], '/'),
      rule('uploads', 'uploads.example.com', ['GET', 'POST', 'PUT'], '/'),
    ],
    bindings: [githubBinding, modelBinding],
    credentials: [],
    budgets: {
      perSession: WIDE,
      perRole: [
        { role: CODER, budget: WIDE },
        { role: REVIEWER, budget: WIDE },
      ],
    },
    maxRedirects: count(3),
    maxResponseBytes: count(1_000_000),
    ...overrides,
  };
}

export function request(
  method: HttpMethod,
  urlText: string,
  options: { readonly headers?: readonly HttpHeader[]; readonly body?: string; readonly role?: string } = {},
): EgressRequest {
  return {
    caller,
    role: role(options.role ?? 'coder'),
    method,
    url: url(urlText),
    headers: options.headers ?? [],
    body: options.body === undefined ? { kind: 'NoBody' } : { kind: 'Body', payload: textPayload(options.body) },
  };
}

export const NO_USAGE: EgressUsageSnapshot = { session: { requests: 0, bytes: 0, spend: 0 }, perRole: [] };

export const secrets: Secrets = {
  read: (id) => {
    const found = ALL_SECRETS.find((secret) => secret.id === id);
    return Promise.resolve(found === undefined ? err({ kind: 'SecretMissing', id }) : ok(found.value));
  },
};

export function streamOf(chunks: readonly (string | Uint8Array)[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(typeof chunk === 'string' ? utf8Encode(chunk) : chunk);
      controller.close();
    },
  });
}

export interface Reply {
  readonly status: number;
  readonly headers?: readonly HttpHeader[];
  readonly body?: string | readonly (string | Uint8Array)[] | ReadableStream<Uint8Array>;
}

export interface FakeTransport {
  readonly transport: Transport;
  /** Every request the proxy handed to the transport, in order. */
  readonly sent: TransportRequest[];
}

/** A transport that answers from `respond` and remembers what it was asked to send. */
export function fakeTransport(respond: (request: TransportRequest) => Reply): FakeTransport {
  const sent: TransportRequest[] = [];
  const transport: Transport = (transportRequest) => {
    sent.push(transportRequest);
    let reply: Reply;
    try {
      reply = respond(transportRequest);
    } catch (cause) {
      return Promise.reject(cause);
    }
    const body = reply.body ?? '';
    const response: TransportResponse = {
      status: reply.status,
      headers: reply.headers ?? [],
      body: body instanceof ReadableStream ? body : streamOf(typeof body === 'string' ? [body] : body),
    };
    return Promise.resolve(response);
  };
  return { transport, sent };
}

export function text(bytes: Uint8Array): string {
  const decoded = utf8Decode(bytes);
  if (decoded.kind === 'NotUtf8') throw new Error('not UTF-8');
  return decoded.text;
}

/** Serialises a value the way a log would, with bytes as text and as base64, to search it for a secret. */
export function serialise(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    item instanceof Uint8Array ? { text: Buffer.from(item).toString('latin1'), base64: Buffer.from(item).toString('base64') } : item,
  );
}

export const header = (headers: readonly HttpHeader[], name: string): string | undefined =>
  headers.find((candidate) => candidate.name.toLowerCase() === name.toLowerCase())?.value;

/** A mint for a proxy whose parameters name no credential: it is never asked for a token. */
export const noMint: CredentialMint = {
  token: () => Promise.reject(new Error('this test names no credential, and the proxy asked for a token')),
  invalidate: () => {
    throw new Error('this test names no credential, and the proxy invalidated a token');
  },
  held: () => [],
  remember: (handed) => {
    if (handed.length > 0) throw new Error('this test names no credential, and the proxy was given tokens handed out');
  },
  now: () => Date.now(),
};
