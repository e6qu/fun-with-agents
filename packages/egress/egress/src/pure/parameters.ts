// Checks on `EgressParameters` that the types cannot express. Configuration is
// parsed elsewhere; these are the assumptions the proxy's code rests on, and a
// proxy is not created from parameters that break one.

import { CHATGPT_BOOTSTRAP_CLIENT_ID, HANDED_OUT_MAX_LIFETIME_MS, absurd, credentialInputs, credentialTokenEndpoint } from '@fwa/core';
import type { BindingScope, EgressParameters, HostName, MintedCredential, RoleName, RulePath, SecretBinding, SecretId } from '@fwa/core';
import { roleBudget } from './budget.ts';
import { CONNECTION_HEADERS, isHeaderName, isHeaderValue, sameHeaderName } from './headers.ts';
import { matchRule, pathAllowed } from './rules.ts';
import { attachmentHeader } from './secrets.ts';
import { formatHttpsUrl, isNormalHttpsUrl, normalisePath } from './url.ts';

export type EgressParameterProblem =
  | { readonly kind: 'DuplicateRuleId'; readonly id: string }
  /** The prefix, or the exact path, is not in the normal form of `normalisePath`, so it could never match as written. */
  | { readonly kind: 'PathPrefixNotNormalised'; readonly rule: string; readonly pathPrefix: string }
  /** A rule names a role that has no budget, so the role could never send. */
  | { readonly kind: 'RoleWithoutBudget'; readonly rule: string; readonly role: RoleName }
  | { readonly kind: 'DuplicateRoleBudget'; readonly role: RoleName }
  /** Two bindings could both cover one request: the same host and role, and scopes that meet. */
  | {
      readonly kind: 'AmbiguousBinding';
      readonly host: HostName;
      readonly role: RoleName;
      readonly first: SecretId;
      readonly second: SecretId;
    }
  | { readonly kind: 'MalformedAttachment'; readonly secret: SecretId; readonly detail: string }
  /** A binding's scope names a path that is not in normal form, so it could never cover a request as written. */
  | { readonly kind: 'ScopePathNotNormalised'; readonly secret: SecretId; readonly path: string }
  | { readonly kind: 'DuplicateCredential'; readonly id: SecretId }
  /** A credential's settings cannot work; `detail` says which and why. */
  | { readonly kind: 'MalformedCredential'; readonly id: SecretId; readonly detail: string }
  /** A binding names a secret a credential is minted from: with it attached, an agent could mint tokens itself. */
  | { readonly kind: 'CredentialInputBound'; readonly credential: SecretId; readonly input: SecretId }
  /** A rule lets a role make the request the proxy makes for a credential's token. */
  | { readonly kind: 'TokenEndpointAllowed'; readonly credential: SecretId; readonly rule: string; readonly role: RoleName }
  /** No binding names the credential, so its token would never be used. */
  | { readonly kind: 'UnusedCredential'; readonly id: SecretId }
  /** The token is handed out to a role no binding of the credential covers, where it could go nowhere but the model. */
  | { readonly kind: 'HandedOutUnbound'; readonly id: SecretId; readonly role: RoleName };

/** The paths a prefix covers past itself all begin with this. */
function subtreeBase(prefix: string): string {
  return prefix.endsWith('/') ? prefix : `${prefix}/`;
}

/** True when some path is allowed by both path forms. */
export function pathsMeet(a: RulePath, b: RulePath): boolean {
  if (a.kind === 'Exact') return pathAllowed(a.path, b);
  if (b.kind === 'Exact') return pathAllowed(b.path, a);
  const left = subtreeBase(a.prefix);
  const right = subtreeBase(b.prefix);
  return left.startsWith(right) || right.startsWith(left) || pathAllowed(a.prefix, b) || pathAllowed(b.prefix, a);
}

/** True when some request is covered by both scopes. */
export function scopesMeet(a: BindingScope, b: BindingScope): boolean {
  if (a.kind === 'Every' || b.kind === 'Every') return true;
  return a.methods.some((method) => b.methods.includes(method)) && a.paths.some((left) => b.paths.some((right) => pathsMeet(left, right)));
}

const GITHUB_NAME = /^[A-Za-z0-9._-]+$/;
const GITHUB_PERMISSION = /^[a-z_]+$/;
const DECIMAL_ID = /^[1-9][0-9]*$/;
const OAUTH_SCOPE = /^[\x21\x23-\x5b\x5d-\x7e]+$/;
/** A client ID OpenAI issues: what other implementations of the sign-in accept as one. */
const CLIENT_ID = /^[A-Za-z0-9._-]{1,256}$/;

/** What is wrong with one credential's own settings. */
function credentialProblems(credential: MintedCredential): readonly string[] {
  const problems: string[] = [];
  const lifetime = credential.kind === 'OAuthClientCredentials' ? credential.unstatedLifetimeMs : HANDED_OUT_MAX_LIFETIME_MS;
  switch (credential.kind) {
    case 'GitHubAppInstallation': {
      if (credential.appId.trim() !== credential.appId || credential.appId === '' || !isHeaderValue(credential.appId)) problems.push('appId must be the App\'s ID or client ID, with no spaces');
      if (!DECIMAL_ID.test(credential.installationId)) problems.push('installationId must be the installation\'s number');
      for (const repository of credential.repositories) {
        if (!GITHUB_NAME.test(repository)) problems.push(`"${repository}" is not a repository name without its owner`);
      }
      if (new Set(credential.repositories).size !== credential.repositories.length) problems.push('a repository is named twice');
      for (const permission of credential.permissions) {
        if (!GITHUB_PERMISSION.test(permission.name)) problems.push(`"${permission.name}" is not a GitHub permission name`);
      }
      if (new Set(credential.permissions.map((permission) => permission.name)).size !== credential.permissions.length) problems.push('a permission is named twice');
      break;
    }
    case 'OAuthClientCredentials': {
      if (!isNormalHttpsUrl(credential.tokenUrl)) problems.push(`the token URL ${formatHttpsUrl(credential.tokenUrl)} is not in normal form`);
      if (credential.clientId === '' || !isHeaderValue(credential.clientId)) problems.push('clientId must be a one-line value');
      for (const scope of credential.scopes) {
        if (!OAUTH_SCOPE.test(scope)) problems.push(`"${scope}" is not an OAuth scope token`);
      }
      if (credential.unstatedLifetimeMs < 1_000) problems.push('unstatedLifetimeMs must be at least a second');
      break;
    }
    case 'ChatGptSignIn': {
      if (!CLIENT_ID.test(credential.clientId) || credential.clientId === CHATGPT_BOOTSTRAP_CLIENT_ID) problems.push('clientId must be the client ID `fwa login chatgpt` printed');
      // The token spends the person's plan: it stays in the proxy, where the rules and budgets bound what it is used for.
      if (credential.handOut.kind !== 'Never') problems.push('a ChatGPT sign-in\'s token is never handed out: handOut must be Never');
      break;
    }
    default:
      return absurd(credential);
  }
  if (credential.handOut.kind === 'ToRoles' && lifetime > HANDED_OUT_MAX_LIFETIME_MS) {
    problems.push(`a token handed out lives at most ${HANDED_OUT_MAX_LIFETIME_MS} ms, and unstatedLifetimeMs is longer`);
  }
  return problems;
}

/** Problems of the credentials, and of how bindings and rules meet them. */
function credentialParameterProblems(parameters: EgressParameters): readonly EgressParameterProblem[] {
  const problems: EgressParameterProblem[] = [];
  const ids: SecretId[] = [];
  const roles = [...new Set(parameters.rules.flatMap((rule) => rule.roles))];
  for (const credential of parameters.credentials) {
    if (ids.includes(credential.id)) problems.push({ kind: 'DuplicateCredential', id: credential.id });
    ids.push(credential.id);
    for (const detail of credentialProblems(credential)) problems.push({ kind: 'MalformedCredential', id: credential.id, detail });
    for (const input of credentialInputs(credential)) {
      if (input === credential.id || parameters.credentials.some((other) => other.id === input)) {
        problems.push({ kind: 'MalformedCredential', id: credential.id, detail: `${input} is a credential, and a credential is minted from secrets of the store` });
      }
      if (parameters.bindings.some((binding) => binding.secret === input)) problems.push({ kind: 'CredentialInputBound', credential: credential.id, input });
    }
    const endpoint = credentialTokenEndpoint(credential);
    for (const role of roles) {
      const rule = matchRule(parameters.rules, role, endpoint.method, endpoint.url);
      if (rule.kind === 'Some') problems.push({ kind: 'TokenEndpointAllowed', credential: credential.id, rule: rule.value.id, role });
    }
    const bindings = parameters.bindings.filter((binding) => binding.secret === credential.id);
    if (bindings.length === 0) problems.push({ kind: 'UnusedCredential', id: credential.id });
    if (credential.handOut.kind === 'ToRoles') {
      for (const role of credential.handOut.roles) {
        if (!bindings.some((binding) => binding.roles.includes(role))) problems.push({ kind: 'HandedOutUnbound', id: credential.id, role });
      }
    }
  }
  return problems;
}

function scopeProblems(binding: SecretBinding): readonly EgressParameterProblem[] {
  if (binding.requests.kind === 'Every') return [];
  const problems: EgressParameterProblem[] = [];
  for (const path of binding.requests.paths) {
    const written = path.kind === 'Prefix' ? path.prefix : path.path;
    const normal = normalisePath(written);
    if (!normal.ok || normal.value !== written) problems.push({ kind: 'ScopePathNotNormalised', secret: binding.secret, path: written });
  }
  return problems;
}

export function checkEgressParameters(parameters: EgressParameters): readonly EgressParameterProblem[] {
  const problems: EgressParameterProblem[] = [];

  const ruleIds: string[] = [];
  for (const rule of parameters.rules) {
    if (ruleIds.includes(rule.id)) problems.push({ kind: 'DuplicateRuleId', id: rule.id });
    ruleIds.push(rule.id);
    const written = rule.path.kind === 'Prefix' ? rule.path.prefix : rule.path.path;
    const normal = normalisePath(written);
    if (!normal.ok || normal.value !== written) {
      problems.push({ kind: 'PathPrefixNotNormalised', rule: rule.id, pathPrefix: written });
    }
    for (const role of rule.roles) {
      if (roleBudget(parameters.budgets, role).kind === 'None') problems.push({ kind: 'RoleWithoutBudget', rule: rule.id, role });
    }
  }

  const budgetRoles: RoleName[] = [];
  for (const entry of parameters.budgets.perRole) {
    if (budgetRoles.includes(entry.role)) problems.push({ kind: 'DuplicateRoleBudget', role: entry.role });
    budgetRoles.push(entry.role);
  }

  parameters.bindings.forEach((binding, index) => {
    for (const earlier of parameters.bindings.slice(0, index)) {
      for (const host of binding.hosts) {
        for (const role of binding.roles) {
          if (earlier.hosts.includes(host) && earlier.roles.includes(role) && scopesMeet(earlier.requests, binding.requests)) {
            problems.push({ kind: 'AmbiguousBinding', host, role, first: earlier.secret, second: binding.secret });
          }
        }
      }
    }
    const header = attachmentHeader(binding.attach);
    if (!isHeaderName(header)) {
      problems.push({ kind: 'MalformedAttachment', secret: binding.secret, detail: 'the header name is not a token' });
    } else if (CONNECTION_HEADERS.some((name) => sameHeaderName(name, header))) {
      problems.push({ kind: 'MalformedAttachment', secret: binding.secret, detail: 'the header belongs to the connection' });
    }
    if (binding.attach.kind !== 'Basic' && !isHeaderValue(binding.attach.prefix)) {
      problems.push({ kind: 'MalformedAttachment', secret: binding.secret, detail: 'the prefix is not a one-line header value' });
    }
    if (binding.attach.kind === 'HeaderAndFixed') {
      const names = [header, ...binding.attach.fixed.map((fixed) => fixed.name)];
      for (const fixed of binding.attach.fixed) {
        if (!isHeaderName(fixed.name) || CONNECTION_HEADERS.some((name) => sameHeaderName(name, fixed.name))) {
          problems.push({ kind: 'MalformedAttachment', secret: binding.secret, detail: `the fixed header "${fixed.name}" is not a token, or belongs to the connection` });
        } else if (!isHeaderValue(fixed.value)) {
          problems.push({ kind: 'MalformedAttachment', secret: binding.secret, detail: `the value of the fixed header "${fixed.name}" is not a one-line header value` });
        }
        if (names.filter((name) => sameHeaderName(name, fixed.name)).length > 1) {
          problems.push({ kind: 'MalformedAttachment', secret: binding.secret, detail: `the header "${fixed.name}" is written twice` });
        }
      }
    }
    if (binding.attach.kind === 'Basic' && (binding.attach.username.includes(':') || !isHeaderValue(binding.attach.username))) {
      problems.push({ kind: 'MalformedAttachment', secret: binding.secret, detail: 'the username contains a colon or a line break' });
    }
    problems.push(...scopeProblems(binding));
  });

  problems.push(...credentialParameterProblems(parameters));
  return problems;
}

export function describeParameterProblem(problem: EgressParameterProblem): string {
  switch (problem.kind) {
    case 'DuplicateRuleId':
      return `two egress rules have the id ${problem.id}`;
    case 'PathPrefixNotNormalised':
      return `egress rule ${problem.rule}: the path prefix ${problem.pathPrefix} is not a normalised path`;
    case 'RoleWithoutBudget':
      return `egress rule ${problem.rule}: role ${problem.role} has no egress budget`;
    case 'DuplicateRoleBudget':
      return `role ${problem.role} has two egress budgets`;
    case 'AmbiguousBinding':
      return `secrets ${problem.first} and ${problem.second} are both bound to ${problem.host} for role ${problem.role}, for requests both of their scopes take in`;
    case 'MalformedAttachment':
      return `binding of secret ${problem.secret}: ${problem.detail}`;
    case 'ScopePathNotNormalised':
      return `binding of secret ${problem.secret}: the path ${problem.path} in its requests is not a normalised path`;
    case 'DuplicateCredential':
      return `two credentials have the id ${problem.id}`;
    case 'MalformedCredential':
      return `credential ${problem.id}: ${problem.detail}`;
    case 'CredentialInputBound':
      return `secret ${problem.input} is what credential ${problem.credential} is minted from, and is bound: only the proxy may use it`;
    case 'TokenEndpointAllowed':
      return `egress rule ${problem.rule} lets role ${problem.role} ask for the token of credential ${problem.credential} itself; only the proxy may`;
    case 'UnusedCredential':
      return `no binding names credential ${problem.id}`;
    case 'HandedOutUnbound':
      return `credential ${problem.id} is handed out to role ${problem.role}, and no binding of it covers that role`;
    default:
      return absurd(problem);
  }
}
