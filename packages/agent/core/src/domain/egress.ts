// Domain types for the egress proxy (design section 24). The matching,
// scanning and redaction logic lives in the egress package, except the path
// prefix test, which core also uses to match an extension's needs against the rules.

import type { Count, EffectId, ExecutionId, HookName, HostName, MicroUsd, RoleName, SecretId } from '../base/brand.ts';
import type { Payload } from '../base/payload.ts';
import type { NonEmptyArray } from '../base/result.ts';

export type HttpMethod = 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export const HTTP_METHODS: NonEmptyArray<HttpMethod> = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'];

/** One allow rule (24.2). A request must match a rule completely. */
export interface EgressRule {
  readonly id: string;
  readonly roles: NonEmptyArray<RoleName>;
  readonly host: HostName;
  readonly methods: NonEmptyArray<HttpMethod>;
  readonly path: RulePath;
}

/**
 * Which paths a rule allows. Both forms start with `/` and are in the normal
 * form of the proxy's path normalisation.
 */
export type RulePath =
  /** The path itself or anything beneath it. */
  | { readonly kind: 'Prefix'; readonly prefix: string }
  /** This path and no other: nothing beneath it. For an endpoint whose children do something else (X7). */
  | { readonly kind: 'Exact'; readonly path: string };

/**
 * True when `path` is `prefix` itself or lies beneath it. `/repos/x` covers
 * `/repos/x` and `/repos/x/y` and does not cover `/repos/xy`. A prefix ending
 * in `/` covers only what lies beneath it. Both sides are in the normal form of
 * the proxy's `normalisePath`; the comparison is exact and case-sensitive.
 */
export function pathWithinPrefix(path: string, prefix: string): boolean {
  if (!prefix.startsWith('/')) return false;
  if (prefix.endsWith('/')) return path.startsWith(prefix);
  return path === prefix || path.startsWith(`${prefix}/`);
}

export type SecretAttachment =
  /** Sets `header` to `prefix + secret`, replacing whatever the caller put there. */
  | { readonly kind: 'Header'; readonly header: string; readonly prefix: string }
  /**
   * The same, and with it headers that are not secret and are always sent with
   * this secret, replacing whatever the caller put there: for a key that needs
   * to name what it acts for, such as the workspace an Anthropic key bills.
   */
  | { readonly kind: 'HeaderAndFixed'; readonly header: string; readonly prefix: string; readonly fixed: NonEmptyArray<{ readonly name: string; readonly value: string }> }
  | { readonly kind: 'Basic'; readonly username: string };

export interface SecretBinding {
  readonly secret: SecretId;
  readonly hosts: NonEmptyArray<HostName>;
  readonly attach: SecretAttachment;
  readonly roles: NonEmptyArray<RoleName>;
}

export interface EgressBudget {
  readonly requests: Count;
  readonly bytes: Count;
  readonly spend: MicroUsd;
}

export interface EgressBudgets {
  readonly perSession: EgressBudget;
  readonly perRole: readonly { readonly role: RoleName; readonly budget: EgressBudget }[];
}

export interface EgressUsage {
  readonly requests: number;
  readonly bytes: number;
  readonly spend: number;
}

export interface EgressParameters {
  readonly rules: readonly EgressRule[];
  readonly bindings: readonly SecretBinding[];
  readonly budgets: EgressBudgets;
  readonly maxRedirects: Count;
  readonly maxResponseBytes: Count;
}

/** An HTTPS URL, parsed. No userinfo, no port other than 443, no fragment. */
export interface HttpsUrl {
  readonly host: HostName;
  /** Starts with `/`, normalised: no `.` or `..` segments. */
  readonly path: string;
  /** Without the leading `?`; empty when there is none. */
  readonly query: string;
}

export interface HttpHeader {
  readonly name: string;
  readonly value: string;
}

export type EgressCaller =
  | { readonly kind: 'Tool'; readonly effect: EffectId }
  | { readonly kind: 'Model'; readonly effect: EffectId }
  /** A question to the decision service (27.2), asked for the hook or the judged check behind `effect`. */
  | { readonly kind: 'Decision'; readonly effect: EffectId }
  | { readonly kind: 'Sandbox'; readonly execution: ExecutionId };

export interface EgressRequest {
  readonly caller: EgressCaller;
  readonly role: RoleName;
  readonly method: HttpMethod;
  readonly url: HttpsUrl;
  readonly headers: readonly HttpHeader[];
  readonly body: { readonly kind: 'NoBody' } | { readonly kind: 'Body'; readonly payload: Payload };
}

export type EgressDenial =
  | { readonly kind: 'NoRule'; readonly role: RoleName; readonly method: HttpMethod; readonly host: string; readonly path: string }
  | { readonly kind: 'NotHttps'; readonly url: string }
  | { readonly kind: 'MalformedUrl'; readonly url: string; readonly detail: string }
  | { readonly kind: 'SecretInRequest'; readonly secret: SecretId; readonly host: string }
  /** A secret bound in configuration could not be read from the store, or its value cannot be attached as it is. Nothing is sent without it. */
  | { readonly kind: 'SecretUnavailable'; readonly secret: SecretId }
  | { readonly kind: 'BudgetExceeded'; readonly scope: 'Session' | 'Role'; readonly budget: 'Requests' | 'Bytes' | 'Spend' }
  | { readonly kind: 'TooManyRedirects'; readonly limit: number }
  | { readonly kind: 'ResponseTooLarge'; readonly limit: number }
  /** An egress hook refused the request before it reached the proxy (26.3). Nothing was sent. */
  | { readonly kind: 'HookDenied'; readonly hook: HookName; readonly reason: string; readonly method: HttpMethod; readonly host: string; readonly path: string };

export type EgressDisposition =
  | { readonly kind: 'Sent'; readonly status: number }
  | { readonly kind: 'Denied'; readonly denial: EgressDenial }
  | { readonly kind: 'TransportFailed'; readonly detail: string };

/** What is logged for every request (E8). Never a secret value, never a body. */
export interface EgressRecord {
  readonly caller: EgressCaller;
  readonly role: RoleName;
  readonly rule: { readonly kind: 'Matched'; readonly id: string } | { readonly kind: 'NoRule' };
  readonly method: HttpMethod;
  readonly host: string;
  readonly path: string;
  readonly disposition: EgressDisposition;
  readonly requestBytes: number;
  readonly responseBytes: number;
  readonly secret: { readonly kind: 'Attached'; readonly id: SecretId } | { readonly kind: 'NoSecret' };
  /** How many secret values were redacted from the response (E7). */
  readonly redactions: number;
}

export interface EgressResponse {
  readonly status: number;
  readonly headers: readonly HttpHeader[];
  readonly body: Payload;
}

/** The outcome of one logical request, with a record for every hop including redirects. */
export type EgressOutcome =
  | { readonly kind: 'Responded'; readonly response: EgressResponse; readonly records: NonEmptyArray<EgressRecord> }
  | { readonly kind: 'Denied'; readonly denial: EgressDenial; readonly records: NonEmptyArray<EgressRecord> }
  | { readonly kind: 'TransportFailed'; readonly detail: string; readonly records: NonEmptyArray<EgressRecord> };
