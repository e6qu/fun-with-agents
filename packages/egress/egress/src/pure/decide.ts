// The decision for one hop, and the record of one hop (design 24.2 to 24.5).
//
// Every request and every redirect goes through `decideHop`; there is no other
// way to a `Send`. The order is fixed: rule, budgets, binding, secret scan.

import { absurd, none, some, utf8Encode } from '@fwa/core';
import type {
  EgressCaller,
  EgressDenial,
  EgressDisposition,
  EgressParameters,
  EgressRecord,
  EgressRequest,
  EgressRule,
  HttpMethod,
  HttpsUrl,
  Option,
  RoleName,
  SecretBinding,
  SecretId,
} from '@fwa/core';
import { checkBudgets } from './budget.ts';
import type { UsageInScope } from './budget.ts';
import { headersSize } from './headers.ts';
import { compileSecretPatterns } from './patterns.ts';
import type { SecretPatterns, SecretValue } from './patterns.ts';
import { redactTextWith, redactUrlTextWith } from './redact.ts';
import { matchRule } from './rules.ts';
import { findSecretInRequestWith, mayCarry, selectBinding } from './secrets.ts';
import { formatHttpsUrl, isNormalHttpsUrl } from './url.ts';

export type EgressDecision =
  | { readonly kind: 'Send'; readonly rule: EgressRule; readonly binding: Option<SecretBinding> }
  /** `rule` is the rule that matched before something else refused the request. */
  | { readonly kind: 'Deny'; readonly denial: EgressDenial; readonly rule: Option<EgressRule> };

/**
 * The size of a request as counted against the byte budget: its URL, the
 * caller's header names and values, and its body. The attached secret is not
 * counted, so sizes say nothing about it.
 */
export function requestSize(request: EgressRequest): number {
  const body = request.body.kind === 'Body' ? request.body.payload.bytes.length : 0;
  return utf8Encode(formatHttpsUrl(request.url)).length + headersSize(request.headers) + body;
}

/**
 * Decides one request. `secrets` are all the secret values the proxy holds,
 * the tokens it has minted among them. The request is refused if it holds any
 * of them that its caller may not send (E6, `mayCarry`): the one the proxy
 * attaches is put in after this, in place of whatever the caller sent there.
 */
export function decide(
  parameters: EgressParameters,
  request: EgressRequest,
  usage: UsageInScope,
  secrets: readonly SecretValue[],
): EgressDecision {
  // Judged first: the rules below compare the path as it is, and the transport sends it as it is.
  if (!isNormalHttpsUrl(request.url)) {
    return { kind: 'Deny', denial: { kind: 'MalformedUrl', url: formatHttpsUrl(request.url), detail: 'the URL is not in normal form' }, rule: none };
  }
  const rule = matchRule(parameters.rules, request.role, request.method, request.url);
  if (rule.kind === 'None') {
    return {
      kind: 'Deny',
      denial: { kind: 'NoRule', role: request.role, method: request.method, host: request.url.host, path: request.url.path },
      rule: none,
    };
  }
  const overBudget = checkBudgets(parameters.budgets, request.role, usage, requestSize(request));
  if (overBudget.kind === 'Some') return { kind: 'Deny', denial: overBudget.value, rule };
  const binding = selectBinding(parameters.bindings, request.role, request.method, request.url);
  const forbidden = secrets.filter((secret) => !mayCarry(parameters, request, secret.id));
  const leaked = findSecretInRequestWith(compileSecretPatterns(forbidden), request);
  if (leaked.kind === 'Some') {
    return { kind: 'Deny', denial: { kind: 'SecretInRequest', secret: leaked.value, host: request.url.host }, rule };
  }
  return { kind: 'Send', rule: rule.value, binding };
}

/**
 * `decide` for the hop reached after `redirectsFollowed` redirects; zero is the
 * original request. A redirect is a brand-new request to the rules (E3), and
 * one more than `maxRedirects` is refused.
 */
export function decideHop(
  parameters: EgressParameters,
  request: EgressRequest,
  usage: UsageInScope,
  secrets: readonly SecretValue[],
  redirectsFollowed: number,
): EgressDecision {
  if (redirectsFollowed > parameters.maxRedirects) {
    return {
      kind: 'Deny',
      denial: { kind: 'TooManyRedirects', limit: parameters.maxRedirects },
      rule: matchRule(parameters.rules, request.role, request.method, request.url),
    };
  }
  return decide(parameters, request, usage, secrets);
}

/** Why a hop ended without a response. */
export type Refusal = Exclude<EgressDisposition, { readonly kind: 'Sent' }>;

/** What happened to one hop: everything a record is made from. */
export type Hop =
  /** No request could be formed: the URL did not parse. */
  | {
      readonly kind: 'Unroutable';
      readonly caller: EgressCaller;
      readonly role: RoleName;
      readonly method: HttpMethod;
      readonly refusal: Refusal;
    }
  /** A request was formed and nothing was sent. */
  | { readonly kind: 'NotSent'; readonly request: EgressRequest; readonly rule: Option<EgressRule>; readonly refusal: Refusal }
  /**
   * The proxy's own request for a credential's token (24.3), made for a
   * request of `role` and charged to it. It carried the credential's input
   * secret, `input`, as itself or as the signature it made.
   */
  | {
      readonly kind: 'Exchange';
      readonly caller: EgressCaller;
      readonly role: RoleName;
      readonly credential: SecretId;
      readonly input: SecretId;
      readonly method: HttpMethod;
      readonly url: HttpsUrl;
      readonly disposition: EgressDisposition;
      readonly requestBytes: number;
      readonly responseBytes: number;
    }
  /** The request went to the transport. */
  | {
      readonly kind: 'Sent';
      readonly request: EgressRequest;
      readonly rule: EgressRule;
      readonly secret: Option<SecretId>;
      readonly disposition: EgressDisposition;
      readonly requestBytes: number;
      readonly responseBytes: number;
      readonly redactions: number;
    };

/** A denial with any secret value in its text replaced. */
export function redactDenial(patterns: SecretPatterns, denial: EgressDenial): EgressDenial {
  switch (denial.kind) {
    case 'NoRule':
      return {
        ...denial,
        host: redactTextWith(patterns, denial.host).text,
        path: redactUrlTextWith(patterns, denial.path).text,
      };
    case 'HookDenied':
      return {
        ...denial,
        host: redactTextWith(patterns, denial.host).text,
        path: redactUrlTextWith(patterns, denial.path).text,
        reason: redactTextWith(patterns, denial.reason).text,
      };
    case 'NotHttps':
      return { kind: 'NotHttps', url: redactUrlTextWith(patterns, denial.url).text };
    case 'MalformedUrl':
      return { kind: 'MalformedUrl', url: redactUrlTextWith(patterns, denial.url).text, detail: denial.detail };
    case 'CredentialUnavailable':
      return { ...denial, detail: redactTextWith(patterns, denial.detail).text };
    case 'SecretInRequest':
    case 'SecretUnavailable':
    case 'PartialResponse':
    case 'BudgetExceeded':
    case 'TooManyRedirects':
    case 'ResponseTooLarge':
      return denial;
    default:
      return absurd(denial);
  }
}

function redactDisposition(patterns: SecretPatterns, disposition: EgressDisposition): EgressDisposition {
  switch (disposition.kind) {
    case 'Sent':
      return disposition;
    case 'Denied':
      return { kind: 'Denied', denial: redactDenial(patterns, disposition.denial) };
    case 'TransportFailed':
      return { kind: 'TransportFailed', detail: redactTextWith(patterns, disposition.detail).text };
    default:
      return absurd(disposition);
  }
}

/**
 * The record of one hop (E8). `patterns` are the proxy's secret patterns: the
 * path, a denial's text and a failure's detail are redacted with them, so a
 * record never holds a secret value, only the id of the one attached.
 */
export function recordHop(patterns: SecretPatterns, hop: Hop): EgressRecord {
  switch (hop.kind) {
    case 'Unroutable':
      return {
        caller: hop.caller,
        role: hop.role,
        rule: { kind: 'NoRule' },
        method: hop.method,
        host: '',
        path: '',
        disposition: redactDisposition(patterns, hop.refusal),
        requestBytes: 0,
        responseBytes: 0,
        secret: { kind: 'NoSecret' },
        redactions: 0,
      };
    case 'NotSent':
      return {
        caller: hop.request.caller,
        role: hop.request.role,
        rule: hop.rule.kind === 'Some' ? { kind: 'Matched', id: hop.rule.value.id } : { kind: 'NoRule' },
        method: hop.request.method,
        host: redactTextWith(patterns, hop.request.url.host).text,
        path: redactUrlTextWith(patterns, hop.request.url.path).text,
        disposition: redactDisposition(patterns, hop.refusal),
        requestBytes: 0,
        responseBytes: 0,
        secret: { kind: 'NoSecret' },
        redactions: 0,
      };
    case 'Exchange':
      return {
        caller: hop.caller,
        role: hop.role,
        rule: { kind: 'Exchange', credential: hop.credential },
        method: hop.method,
        host: hop.url.host,
        path: hop.url.path,
        disposition: redactDisposition(patterns, hop.disposition),
        requestBytes: hop.requestBytes,
        responseBytes: hop.responseBytes,
        secret: { kind: 'Attached', id: hop.input },
        redactions: 0,
      };
    case 'Sent':
      return {
        caller: hop.request.caller,
        role: hop.request.role,
        rule: { kind: 'Matched', id: hop.rule.id },
        method: hop.request.method,
        host: redactTextWith(patterns, hop.request.url.host).text,
        path: redactUrlTextWith(patterns, hop.request.url.path).text,
        disposition: redactDisposition(patterns, hop.disposition),
        requestBytes: hop.requestBytes,
        responseBytes: hop.responseBytes,
        secret: hop.secret.kind === 'Some' ? { kind: 'Attached', id: hop.secret.value } : { kind: 'NoSecret' },
        redactions: hop.redactions,
      };
    default:
      return absurd(hop);
  }
}

/** One line for a person or a model. A `NoRule` denial names what a rule would have to allow (E11). */
export function describeDenial(denial: EgressDenial): string {
  switch (denial.kind) {
    case 'NoRule':
      return `egress denied: no rule allows role ${denial.role} to send ${denial.method} to ${denial.host}${denial.path}`;
    case 'NotHttps':
      return `egress denied: only https is allowed: ${denial.url}`;
    case 'MalformedUrl':
      return `egress denied: ${denial.detail}: ${denial.url}`;
    case 'SecretInRequest':
      return `egress denied: the request to ${denial.host} contains the value of secret ${denial.secret}, which no request may carry there: the proxy attaches secrets, callers never send them`;
    case 'SecretUnavailable':
      return `egress denied: secret ${denial.secret} is bound in configuration but could not be read from the secret store, or its value is empty or holds a line break, a NUL or a character a header cannot carry`;
    case 'CredentialUnavailable':
      return `egress denied: the token of credential ${denial.secret} could not be obtained: ${denial.detail}`;
    case 'PartialResponse':
      return 'egress denied: the upstream answered with part of a resource (206) to a request that carried a secret; only whole responses are taken';
    case 'BudgetExceeded':
      return `egress denied: the ${budgetWord(denial.budget)} budget of the ${denial.scope === 'Session' ? 'session' : 'role'} is exhausted`;
    case 'TooManyRedirects':
      return `egress denied: more than ${String(denial.limit)} redirects`;
    case 'ResponseTooLarge':
      return `egress denied: the response is larger than ${String(denial.limit)} bytes`;
    case 'HookDenied':
      return `egress denied: the egress hook "${denial.hook}" refused ${denial.method} to ${denial.host}${denial.path}: ${denial.reason}`;
    default:
      return absurd(denial);
  }
}

function budgetWord(budget: 'Requests' | 'Bytes' | 'Spend'): string {
  switch (budget) {
    case 'Requests':
      return 'request';
    case 'Bytes':
      return 'byte';
    case 'Spend':
      return 'spend';
    default:
      return absurd(budget);
  }
}

/** The secret a binding names, when there is a binding. */
export function boundSecret(binding: Option<SecretBinding>): Option<SecretId> {
  return binding.kind === 'Some' ? some(binding.value.secret) : none;
}
