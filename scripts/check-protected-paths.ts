// Marks a pull request that touches a protected path as needing the owner
// (design 18.4, X8), and fails the check unless the owner opened it.
//
// CI runs this from the base branch (see .github/workflows/protected-paths.yml),
// so the script and the list it reads are the merged ones, never the pull
// request's own. It reads only the names of the files the pull request changes;
// it does not check out or run anything from it.
//
// It imports by relative path and uses nothing that has to be installed, so the
// job that holds the permission to label installs no dependency.
//
// Run with:
//   node scripts/check-protected-paths.ts --api <url of the host's API> --repository <owner/name>
//     --pull-request <number> --changed-files <how many files the host says it changes>
//     --author <account that opened it> --owner <account that owns the repository>
//     --token-env <variable holding the token>
// Every option is required. Exit code 0: the check passes. 1: it needs the owner. 2: usage.

import process from 'node:process';
import { parseArgs } from 'node:util';
import { NEEDS_OWNER_LABEL, describeVerdict, ownerVerdict, verdictLabels, verdictPasses } from '../packages/agent/self/src/protected-paths/protected-check.ts';
import { PROTECTED_PATHS } from '../packages/agent/self/src/protected-paths/protected-paths.ts';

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
      'token-env': { type: 'string' },
    },
  });
  const { api, repository, author, owner } = values;
  const pullRequest = values['pull-request'];
  const changedFiles = values['changed-files'];
  const tokenEnv = values['token-env'];
  if (api === undefined || repository === undefined || pullRequest === undefined || changedFiles === undefined || author === undefined || owner === undefined || tokenEnv === undefined) {
    return 'every option is required: --api --repository --pull-request --changed-files --author --owner --token-env';
  }
  // These become part of a URL: nothing but the plain forms is accepted.
  if (!/^https?:\/\/[A-Za-z0-9.:[\]-]+(\/[A-Za-z0-9._/-]*)?$/.test(api)) return `--api is not a plain URL: ${api}`;
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) return `--repository is not owner/name: ${repository}`;
  if (!/^[1-9][0-9]*$/.test(pullRequest)) return `--pull-request is not a number: ${pullRequest}`;
  if (!/^(0|[1-9][0-9]*)$/.test(changedFiles)) return `--changed-files is not a count: ${changedFiles}`;
  const token = process.env[tokenEnv];
  if (token === undefined || token === '') return `the variable ${tokenEnv} named by --token-env is not set`;
  return { api: api.replace(/\/+$/, ''), repository, pullRequest, changedFiles: Number(changedFiles), author, owner, token };
}

function headers(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'fwa-protected-paths' };
}

/** One listed file: its path, and the path it had before when it was renamed. */
function pathsOf(entry: unknown): readonly string[] {
  if (typeof entry !== 'object' || entry === null || !('filename' in entry) || typeof entry.filename !== 'string') throw new Error('the host listed a file with no name');
  if (!('previous_filename' in entry) || entry.previous_filename === undefined || entry.previous_filename === null) return [entry.filename];
  if (typeof entry.previous_filename !== 'string') throw new Error(`the host listed ${entry.filename} with a previous name that is not text`);
  // A file moved out of a protected directory touches it as much as one moved in.
  return [entry.filename, entry.previous_filename];
}

async function changedPaths(given: Options): Promise<{ readonly paths: readonly string[]; readonly files: number }> {
  const paths: string[] = [];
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
  const verdict = ownerVerdict(PROTECTED_PATHS, { changed: changed.paths, listedFiles: changed.files, expectedFiles: given.changedFiles, author: given.author, owner: given.owner });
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
