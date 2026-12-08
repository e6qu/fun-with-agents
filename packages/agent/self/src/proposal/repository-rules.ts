// What the agent may ask of its own repository's host (X7): create the objects
// of one commit, create a branch for it, and open a pull request. Nothing here
// names a merge, an approval, or an update of an existing branch, and the
// configuration check below refuses egress rules that would allow one.

import { sameSecretSource } from '@fwa/core';
import type { EgressRule, HostName, HttpMethod, MintedCredential, RoleName, SecretBinding } from '@fwa/core';

export interface RepositoryIdentity {
  readonly host: HostName;
  readonly owner: string;
  readonly name: string;
  /** The role the session's own requests to the host are made as. No agent runs as it. */
  readonly role: RoleName;
}

/**
 * Where a proposal's evaluation evidence comes from, as far as the repository
 * host is concerned (17.3, X12). `GitHubActions` starts the evaluation
 * workflow on the host and reads its result; `Local` reads the candidate's
 * changed files from the host and evaluates them on the session's machine.
 */
export type EvaluatorRequests = { readonly kind: 'GitHubActions'; readonly workflow: string } | { readonly kind: 'Local' };

export interface AllowedRequest {
  readonly method: HttpMethod;
  readonly path: string;
  /** `Exact`: this path only. `Beneath`: this path or below it, for reading one object by its id. */
  readonly match: 'Exact' | 'Beneath';
  readonly what: string;
}

/**
 * Every request the proposal flow makes (18.3), for a host that speaks the
 * GitHub REST API. The writes are `POST`s to five exact paths. A `POST` to
 * `/git/refs` creates a reference and fails if it exists, so it cannot move
 * the default branch; moving one is a `PATCH`, which is not here. A merge is
 * `PUT .../pulls/N/merge` or `POST .../merges`, and an approval is
 * `POST .../pulls/N/reviews`: none is here, and an exact path allows nothing
 * beneath it.
 */
export function repositoryRequests(repository: RepositoryIdentity, evaluator: EvaluatorRequests): readonly AllowedRequest[] {
  const base = `/repos/${repository.owner}/${repository.name}`;
  return [
    { method: 'GET', path: `${base}/git/commits`, match: 'Beneath', what: 'read the running commit, for its tree' },
    { method: 'POST', path: `${base}/git/blobs`, match: 'Exact', what: 'create a file object' },
    { method: 'POST', path: `${base}/git/trees`, match: 'Exact', what: 'create a tree object' },
    { method: 'POST', path: `${base}/git/commits`, match: 'Exact', what: 'create a commit object' },
    { method: 'POST', path: `${base}/git/refs`, match: 'Exact', what: 'create the branch' },
    { method: 'POST', path: `${base}/pulls`, match: 'Exact', what: 'open the pull request' },
    { method: 'GET', path: `${base}/pulls`, match: 'Exact', what: 'find a pull request that was already opened' },
    ...evaluatorRequests(base, evaluator),
  ];
}

/**
 * What asking for and reading an evaluation sends. Starting the workflow is
 * the one write, to one exact path; a dispatch names the workflow file, so no
 * other workflow can be started this way. Everything else is reading.
 */
function evaluatorRequests(base: string, evaluator: EvaluatorRequests): readonly AllowedRequest[] {
  switch (evaluator.kind) {
    case 'GitHubActions': {
      const workflow = `${base}/actions/workflows/${evaluator.workflow}`;
      return [
        { method: 'POST', path: `${workflow}/dispatches`, match: 'Exact', what: 'start the evaluation workflow' },
        { method: 'GET', path: `${workflow}/runs`, match: 'Exact', what: 'find the evaluation run' },
        { method: 'GET', path: `${base}/actions/runs`, match: 'Beneath', what: 'list the artifacts of the evaluation run' },
        { method: 'GET', path: `${base}/actions/artifacts`, match: 'Beneath', what: 'download the evaluation result' },
      ];
    }
    case 'Local':
      return [
        { method: 'GET', path: `${base}/compare`, match: 'Beneath', what: 'list the files the candidate changed' },
        { method: 'GET', path: `${base}/git/blobs`, match: 'Beneath', what: 'read a file the candidate changed' },
      ];
  }
}

function isRead(method: HttpMethod): boolean {
  return method === 'GET' || method === 'HEAD';
}

/**
 * The problems with the egress rules and secret bindings that concern the
 * repository host (X7). A rule on that host may allow reading to anyone. A
 * rule that allows anything else must be for the repository role alone, with
 * an exact path, and be one of `repositoryRequests`. The host's credential may
 * be bound to the repository role alone, so no agent's request carries it.
 */
export function checkRepositoryRules(
  repository: RepositoryIdentity,
  evaluator: EvaluatorRequests,
  rules: readonly EgressRule[],
  bindings: readonly SecretBinding[],
  minted: readonly MintedCredential[],
): readonly string[] {
  const problems: string[] = [];
  const allowed = repositoryRequests(repository, evaluator);
  for (const rule of rules) {
    if (rule.host !== repository.host) continue;
    for (const method of rule.methods) {
      if (isRead(method)) continue;
      if (rule.roles.length !== 1 || rule.roles[0] !== repository.role) {
        problems.push(`egress rule ${rule.id} allows ${method} on the repository host to roles other than "${repository.role}"`);
        continue;
      }
      const path = rule.path;
      if (path.kind !== 'Exact') {
        problems.push(`egress rule ${rule.id} allows ${method} beneath ${path.prefix} on the repository host; a rule that writes there must name one exact path`);
        continue;
      }
      if (!allowed.some((request) => request.method === method && request.match === 'Exact' && request.path === path.path)) {
        problems.push(`egress rule ${rule.id} allows ${method} ${path.path} on the repository host, which is not one of the requests the proposal flow makes`);
      }
    }
  }
  for (const request of allowed) {
    const covered = rules.some(
      (rule) =>
        rule.host === repository.host &&
        rule.roles.includes(repository.role) &&
        rule.methods.includes(request.method) &&
        (request.match === 'Exact' ? rule.path.kind === 'Exact' && rule.path.path === request.path : rule.path.kind === 'Prefix' && rule.path.prefix === request.path),
    );
    if (!covered) problems.push(`no egress rule lets role "${repository.role}" ${request.method} ${request.path} (${request.what})`);
  }
  for (const binding of bindings) {
    if (!binding.hosts.includes(repository.host)) continue;
    if (binding.roles.length !== 1 || binding.roles[0] !== repository.role) {
      problems.push(`the secret "${binding.secret}" is bound to the repository host for roles other than "${repository.role}"`);
    }
  }
  // The credential is the repository role's alone: bound a second time, to another host such as the git
  // host, or for another role, it would let an agent push with it, to the default branch among others.
  // A credential minted from the same key is the same credential: it can be given the same repository and permissions.
  const credentials = bindings.filter((binding) => binding.hosts.includes(repository.host)).map((binding) => binding.secret);
  for (const binding of bindings) {
    const same = credentials.find((credential) => sameSecretSource(credential, binding.secret, minted));
    if (same === undefined) continue;
    // A binding at the repository host itself is held to its role above.
    const elsewhere = binding.hosts.filter((host) => host !== repository.host);
    if (elsewhere.length === 0) continue;
    problems.push(
      same === binding.secret
        ? `the secret "${binding.secret}" is the repository host's credential and is also bound to ${elsewhere.join(', ')}`
        : `the secret "${binding.secret}" is minted from the same key as "${same}", the repository host's credential, and is bound to ${elsewhere.join(', ')}`,
    );
  }
  if (!bindings.some((binding) => binding.hosts.includes(repository.host) && binding.roles.includes(repository.role))) {
    problems.push(`no secret is bound to the repository host for role "${repository.role}"`);
  }
  return problems;
}
