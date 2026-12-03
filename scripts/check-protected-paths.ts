// Marks a pull request that touches a protected path as needing the owner
// (design 18.4, X8), and fails the check unless the owner opened it. A pull
// request the agent's own account opened fails when it changes anything the
// agent may not write (X12): only paths on the agent-writable list, less the
// protected paths, pass.
//
// CI runs this from the base branch (see .github/workflows/protected-paths.yml),
// so the script and the list it reads are the merged ones, never the pull
// request's own. It reads only the names of the files the pull request changes;
// it does not check out or run anything from it.
//
// It imports by relative path and uses nothing that has to be installed, so the
// job that holds the permission to label installs no dependency. The lists'
// matcher is the core's: the one import of `@fwa/core` is resolved to the
// core's source in this checkout, which imports nothing outside itself.
//
// Run with:
//   node scripts/check-protected-paths.ts --api <url of the host's API> --repository <owner/name>
//     --pull-request <number> --changed-files <how many files the host says it changes>
//     --author <account that opened it> --owner <account that owns the repository>
//     (--agent-account <account the agent opens pull requests as> | --no-agent-account) --token-env <variable holding the token>
// Every option is required; exactly one of --agent-account and --no-agent-account. Exit code 0: the check passes. 1: it needs the owner. 2: usage.

import { registerHooks } from 'node:module';
import { dirname, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import type { PathChange } from '../packages/agent/self/src/protected-paths/protected.ts';
import type { AgentAccount } from '../packages/agent/self/src/protected-paths/protected-check.ts';

const CORE = pathToFileURL(resolve(dirname(fileURLToPath(import.meta.url)), '../packages/agent/core/src/index.ts')).href;
registerHooks({ resolve: (specifier, context, next) => (specifier === '@fwa/core' ? { url: CORE, shortCircuit: true } : next(specifier, context)) });
// Imported after the hook is in place, so `@fwa/core` resolves without an install.
const { NEEDS_OWNER_LABEL, agentAccountProblem, describeVerdict, ownerVerdict, verdictLabels, verdictPasses } = await import('../packages/agent/self/src/protected-paths/protected-check.ts');
const { PROTECTED_PATHS } = await import('../packages/agent/self/src/protected-paths/protected-paths.ts');
const { AGENT_WRITABLE } = await import('../packages/agent/self/src/protected-paths/agent-writable.ts');

const PAGE_SIZE = 100;
/** The host lists at most this many pages of files. Beyond them the count below no longer adds up, and the verdict says so. */
const MAX_PAGES = 30;

interface Options {
  readonly api: string;
  readonly repository: string;
  readonly pullRequest: string;
  readonly changedFiles: number;
  readonly author: string;
  readonly owner: string;
  readonly agentAccount: AgentAccount;
  readonly token: string;
}

function options(): Options | string {
  const { values } = parseArgs({
    options: {
      api: { type: 'string' },
      repository: { type: 'string' },
      'pull-request': { type: 'string' },
      'changed-files': { type: 'string' },
      author: { type: 'string' },
      owner: { type: 'string' },
      'agent-account': { type: 'string' },
      'no-agent-account': { type: 'boolean' },
      'token-env': { type: 'string' },
    },
  });
  const { api, repository, author, owner } = values;
  const pullRequest = values['pull-request'];
  const changedFiles = values['changed-files'];
  const tokenEnv = values['token-env'];
  const login = values['agent-account'];
  const noAgent = values['no-agent-account'] === true;
  if (api === undefined || repository === undefined || pullRequest === undefined || changedFiles === undefined || author === undefined || owner === undefined || tokenEnv === undefined) {
    return 'every option is required: --api --repository --pull-request --changed-files --author --owner, --agent-account or --no-agent-account, --token-env';
  }
  // Whether the agent has an account is said, never assumed: a missing value is not "none".
  if ((login === undefined) === !noAgent) return 'give exactly one of --agent-account <account the agent opens pull requests as> and --no-agent-account';
  const agentAccount: AgentAccount = login === undefined ? { kind: 'None' } : { kind: 'Account', login };
  const accountProblem = agentAccountProblem(agentAccount, owner);
  if (accountProblem !== undefined) return accountProblem;
  // These become part of a URL: nothing but the plain forms is accepted.
  if (!/^https?:\/\/[A-Za-z0-9.:[\]-]+(\/[A-Za-z0-9._/-]*)?$/.test(api)) return `--api is not a plain URL: ${api}`;
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) return `--repository is not owner/name: ${repository}`;
  if (!/^[1-9][0-9]*$/.test(pullRequest)) return `--pull-request is not a number: ${pullRequest}`;
  if (!/^(0|[1-9][0-9]*)$/.test(changedFiles)) return `--changed-files is not a count: ${changedFiles}`;
  const token = process.env[tokenEnv];
  if (token === undefined || token === '') return `the variable ${tokenEnv} named by --token-env is not set`;
  return { api: api.replace(/\/+$/, ''), repository, pullRequest, changedFiles: Number(changedFiles), author, owner, agentAccount, token };
}

function headers(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'fwa-protected-paths' };
}

/**
 * One listed file: its path and how it changed, and for a rename the path it
 * had before, removed. A status the host adds later is taken as a change to a
 * file that is there, the reading that allows least.
 */
function pathsOf(entry: unknown): readonly PathChange[] {
  if (typeof entry !== 'object' || entry === null || !('filename' in entry) || typeof entry.filename !== 'string') throw new Error('the host listed a file with no name');
  const status = 'status' in entry && typeof entry.status === 'string' ? entry.status : '';
  const added = status === 'added' || status === 'copied' || status === 'renamed';
  const own: PathChange = { path: entry.filename, change: status === 'removed' ? 'Removed' : added ? 'Added' : 'Modified' };
  if (!('previous_filename' in entry) || entry.previous_filename === undefined || entry.previous_filename === null) {
    if (status === 'renamed') throw new Error(`the host listed ${entry.filename} as renamed with no previous name`);
    return [own];
  }
  if (typeof entry.previous_filename !== 'string') throw new Error(`the host listed ${entry.filename} with a previous name that is not text`);
  // A file moved out of a protected directory touches it as much as one moved in; a renamed file is no longer where it was.
  return [own, { path: entry.previous_filename, change: status === 'copied' ? 'Modified' : 'Removed' }];
}

async function changedPaths(given: Options): Promise<{ readonly paths: readonly PathChange[]; readonly files: number }> {
  const paths: PathChange[] = [];
  let files = 0;
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const url = `${given.api}/repos/${given.repository}/pulls/${given.pullRequest}/files?per_page=${String(PAGE_SIZE)}&page=${String(page)}`;
    const response = await fetch(url, { headers: headers(given.token) });
    if (response.status !== 200) throw new Error(`listing the changed files failed: the host answered ${String(response.status)}`);
    const listed: unknown = JSON.parse(await response.text());
    if (!Array.isArray(listed)) throw new Error('listing the changed files failed: the host did not answer with a list');
    for (const entry of listed) paths.push(...pathsOf(entry));
    files += listed.length;
    if (listed.length < PAGE_SIZE) break;
  }
  return { paths, files };
}

async function label(given: Options): Promise<void> {
  const url = `${given.api}/repos/${given.repository}/issues/${given.pullRequest}/labels`;
  const response = await fetch(url, { method: 'POST', headers: { ...headers(given.token), 'content-type': 'application/json' }, body: JSON.stringify({ labels: [NEEDS_OWNER_LABEL] }) });
  if (response.status !== 200) throw new Error(`labelling the pull request failed: the host answered ${String(response.status)}`);
}

async function main(): Promise<number> {
  const given = options();
  if (typeof given === 'string') {
    process.stderr.write(`${given}\n`);
    return 2;
  }
  const changed = await changedPaths(given);
  const verdict = ownerVerdict(
    { protectedPaths: PROTECTED_PATHS, writable: AGENT_WRITABLE },
    { changed: changed.paths, listedFiles: changed.files, expectedFiles: given.changedFiles, author: given.author, owner: given.owner, agentAccount: given.agentAccount },
  );
  process.stdout.write(`${describeVerdict(verdict)}\n`);
  if (verdictLabels(verdict)) {
    await label(given);
    process.stdout.write(`Labelled "${NEEDS_OWNER_LABEL}".\n`);
  }
  return verdictPasses(verdict) ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (cause: unknown) => {
    // Anything that went wrong leaves the question unanswered, and an unanswered question is not a pass.
    process.stderr.write(`${cause instanceof Error ? cause.message : String(cause)}\n`);
    process.exit(1);
  },
);
