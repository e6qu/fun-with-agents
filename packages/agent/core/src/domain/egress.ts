// Domain types for the egress proxy (design section 24). The matching,
// scanning and redaction logic lives in the egress package, except the path
// prefix test, which core also uses to match an extension's needs against the rules.

import { HostName } from '../base/brand.ts';
import type { Count, EffectId, ExecutionId, HookName, MicroUsd, RoleName, SecretId } from '../base/brand.ts';
import type { Payload } from '../base/payload.ts';
import { absurd } from '../base/result.ts';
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

/**
 * Which of the requests to a binding's hosts carry its secret (24.3). The
 * rules decide whether a request is sent at all; this decides whether it is
 * sent with the secret. A request to the host that no binding covers goes
 * without one.
 */
export type BindingScope =
  /** Every request the rules allow to the binding's hosts. */
  | { readonly kind: 'Every' }
  /** Only those with one of these methods and a path one of these covers, as a rule's path does. */
  | { readonly kind: 'Only'; readonly methods: NonEmptyArray<HttpMethod>; readonly paths: NonEmptyArray<RulePath> };

export interface SecretBinding {
  /** A secret of the store, or a credential the proxy mints (`EgressParameters.credentials`). */
  readonly secret: SecretId;
  readonly hosts: NonEmptyArray<HostName>;
  readonly requests: BindingScope;
  readonly attach: SecretAttachment;
  readonly roles: NonEmptyArray<RoleName>;
}

/**
 * Whether the token a credential mints may be handed to the agent (24.3).
 * Only a minted token can be: it lives at most `HANDED_OUT_MAX_LIFETIME_MS`,
 * and a stored secret lives until someone revokes it.
 */
export type CredentialHandOut =
  /** The token stays in the proxy, as every stored secret does (E4). */
  | { readonly kind: 'Never' }
  /** Agents of these roles may ask for the current token with `credential_token`. */
  | { readonly kind: 'ToRoles'; readonly roles: NonEmptyArray<RoleName> };

/** The longest a token may still have to live when it is handed out: one hour. */
export const HANDED_OUT_MAX_LIFETIME_MS = 3_600_000;

/** A permission a GitHub App installation token is asked for, by GitHub's name for it. */
export interface GitHubPermission {
  readonly name: string;
  readonly access: 'read' | 'write';
}

/**
 * A credential whose token the proxy obtains itself, from secrets only it
 * reads, and renews before it expires (24.3). Its `id` is what bindings name,
 * as they name a stored secret; the token is attached, scanned for and
 * redacted as a secret is.
 */
export type MintedCredential =
  /**
   * An installation token of a GitHub App, for these repositories of the
   * installation and these permissions only. The proxy signs a JSON Web Token
   * with the App's private key and asks `apiHost` for the token; GitHub
   * makes it live one hour.
   */
  | {
      readonly kind: 'GitHubAppInstallation';
      readonly id: SecretId;
      /** `api.github.com`, or a GitHub Enterprise Server's API host. */
      readonly apiHost: HostName;
      /** The App's ID or its client ID: what GitHub takes as the token's issuer. */
      readonly appId: string;
      readonly installationId: string;
      /** The App's private key in PEM, a secret of the store. */
      readonly privateKey: SecretId;
      /** Repository names without the owner: the token reaches these and no other. */
      readonly repositories: NonEmptyArray<string>;
      readonly permissions: NonEmptyArray<GitHubPermission>;
      readonly handOut: CredentialHandOut;
    }
  /**
   * An access token from an OAuth 2.0 token endpoint by the client
   * credentials grant (RFC 6749 4.4). The client authenticates with HTTP Basic
   * (`client_secret_basic`) or with its secret in the form (`client_secret_post`).
   */
  | {
      readonly kind: 'OAuthClientCredentials';
      readonly id: SecretId;
      readonly tokenUrl: HttpsUrl;
      readonly clientId: string;
      /** A secret of the store. */
      readonly clientSecret: SecretId;
      readonly clientAuthentication: 'Basic' | 'Body';
      /** Sent space-separated as `scope`; none is sent when empty. */
      readonly scopes: readonly string[];
      /** How long a token is used when the endpoint does not say how long it lives (`expires_in`). */
      readonly unstatedLifetimeMs: Count;
      readonly handOut: CredentialHandOut;
    }
  /**
   * An access token for the OpenAI API, billed to a ChatGPT plan: OpenAI's
   * Sign in with ChatGPT for open-source and local applications. The person
   * signs in once on the host (`fwa login chatgpt`), which keeps the refresh
   * token it is given; the proxy renews the access token from it by the
   * refresh token grant (RFC 6749 6) at `CHATGPT_TOKEN_URL`, for
   * `CHATGPT_RESOURCE`, and keeps the refresh token that replaces it. A token
   * whose granted scope lacks one of `CHATGPT_PLAN_SCOPES` is refused: the
   * person has not allowed the application to use the plan. Never handed out.
   */
  | {
      readonly kind: 'ChatGptSignIn';
      readonly id: SecretId;
      /** The client ID OpenAI issued at sign-in, which `fwa login chatgpt` prints. Not a secret. */
      readonly clientId: string;
      /** The sign-in's refresh token: a secret of the store, which only a sign-in the host keeps can be (`secrets.signIns`). */
      readonly signIn: SecretId;
      readonly handOut: CredentialHandOut;
    };

function hostNamed(name: string): HostName {
  if (HostName.is(name)) return name;
  throw new Error(`not a host name: ${name}`);
}

/** Where a ChatGPT sign-in's tokens are asked for and renewed. */
export const CHATGPT_TOKEN_URL: HttpsUrl = { host: hostNamed('auth.openai.com'), path: '/api/accounts/oauth/token', query: '' };

/** The client ID a first sign-in starts with, before OpenAI registers the application and issues its own: never one to renew with. */
export const CHATGPT_BOOTSTRAP_CLIENT_ID = 'dynamic_agent_client';

/** The API a ChatGPT sign-in's access token is for, as the `resource` parameter (RFC 8707) names it. */
export const CHATGPT_RESOURCE = 'https://api.openai.com/v1';

/**
 * The scopes a ChatGPT sign-in's token must have been granted to be used for
 * model requests: together they are the person's consent to the application
 * using their plan, which they can withhold or withdraw.
 */
export const CHATGPT_PLAN_SCOPES: NonEmptyArray<string> = ['resource.invoke', 'chatgpt.tokens.use.direct'];

/** The secrets of the store a credential is minted from. They are the proxy's alone: no binding may name one. */
export function credentialInputs(credential: MintedCredential): readonly SecretId[] {
  switch (credential.kind) {
    case 'GitHubAppInstallation':
      return [credential.privateKey];
    case 'OAuthClientCredentials':
      return [credential.clientSecret];
    case 'ChatGptSignIn':
      return [credential.signIn];
    default:
      return absurd(credential);
  }
}

/**
 * The secrets of the store a binding's secret comes from: a stored secret is
 * its own, a minted credential's are those it is minted from.
 */
export function secretSources(secret: SecretId, credentials: readonly MintedCredential[]): readonly SecretId[] {
  const minted = credentials.find((credential) => credential.id === secret);
  return minted === undefined ? [secret] : credentialInputs(minted);
}

/**
 * Whether two binding secrets come from the same secret of the store: the
 * same secret, or credentials minted from one key (M4). Two credentials minted
 * from one GitHub App key can each be given any repository and permission of
 * the installation, so a check that a credential is one role's alone holds for
 * every credential that shares its source.
 */
export function sameSecretSource(a: SecretId, b: SecretId, credentials: readonly MintedCredential[]): boolean {
  if (a === b) return true;
  const sources = secretSources(b, credentials);
  return secretSources(a, credentials).some((source) => sources.includes(source));
}

/** Where a credential's token is asked for: the one request the proxy makes for it, and that no rule may let an agent make. */
export function credentialTokenEndpoint(credential: MintedCredential): { readonly method: HttpMethod; readonly url: HttpsUrl } {
  switch (credential.kind) {
    case 'GitHubAppInstallation':
      return { method: 'POST', url: { host: credential.apiHost, path: `/app/installations/${credential.installationId}/access_tokens`, query: '' } };
    case 'OAuthClientCredentials':
      return { method: 'POST', url: credential.tokenUrl };
    case 'ChatGptSignIn':
      return { method: 'POST', url: CHATGPT_TOKEN_URL };
    default:
      return absurd(credential);
  }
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
  /** Credentials the proxy mints tokens from (24.3); bindings name them by id. */
  readonly credentials: readonly MintedCredential[];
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
  /** The proxy could not mint the token of this credential; `detail` says why, and never holds a secret. Nothing is sent without it. */
  | { readonly kind: 'CredentialUnavailable'; readonly secret: SecretId; readonly detail: string }
  /**
   * The upstream answered a request that carried a secret with part of a
   * resource (206). The proxy asks for whole responses only, since a reflected
   * secret cut into pieces is one it cannot find to redact (E7).
   */
  | { readonly kind: 'PartialResponse' }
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
  /** `Exchange`: the proxy's own request for a credential's token (24.3), made for the caller's request and charged to its role. */
  readonly rule: { readonly kind: 'Matched'; readonly id: string } | { readonly kind: 'NoRule' } | { readonly kind: 'Exchange'; readonly credential: SecretId };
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
