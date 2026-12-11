// The tables of the reach report, from the results file. The prose around
// them is written by hand; these parts are generated so that a rerun can
// replace them.

import { BLOCKERS, isSandboxBlocker, passRate, rankBlockers } from './classify.ts';
import type { Candidate, Counts, Outcome, Repository, RepositoryResult } from './types.ts';

function cell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\n/g, ' ');
}

function seconds(ms: number): string {
  return `${Math.round(ms / 1000)} s`;
}

function countsText(counts: Counts): string {
  const parts = [`${counts.passed} passed`];
  if (counts.failed > 0) parts.push(`${counts.failed} failed`);
  if (counts.errors > 0) parts.push(`${counts.errors} errors`);
  if (counts.skipped + counts.xfailed > 0) parts.push(`${counts.skipped + counts.xfailed} skipped`);
  if (counts.xpassed > 0) parts.push(`${counts.xpassed} xpassed`);
  return parts.join(', ');
}

function filesText(counts: Counts): string {
  const parts = [`${counts.files}`];
  if (counts.filesBroken > 0) parts.push(`${counts.filesBroken} broken`);
  if (counts.filesUnrun > 0) parts.push(`${counts.filesUnrun} unrun`);
  return parts.join(', ');
}

function bringInText(result: RepositoryResult): string {
  switch (result.bringIn.kind) {
    case 'GitFetch':
      return `git_fetch, ${result.bringIn.files} files, ${seconds(result.bringIn.ms)}`;
    case 'Imported':
      return `imported, ${result.bringIn.files} files (git_fetch refused)`;
    case 'Failed':
      return 'could not be brought in';
  }
}

function blockersText(result: RepositoryResult, limit: number): string {
  const listed = result.blockers.filter((blocked) => blocked.blocker !== 'TestFailure').slice(0, limit);
  const failures = result.blockers.find((blocked) => blocked.blocker === 'TestFailure');
  const parts = listed.map((blocked) => `${blocked.blocker} (${blocked.count})`);
  if (failures !== undefined) parts.push(`other failures (${failures.count})`);
  return parts.length === 0 ? '' : parts.join('; ');
}

function whatIfText(result: RepositoryResult): string {
  if (result.whatIf.kind === 'NotRun') return '';
  const supplied = result.whatIf.supplied.length;
  const native = result.whatIf.native.length > 0 ? `; no pure wheel: ${result.whatIf.native.join(', ')}` : '';
  return `${result.whatIf.outcome}: ${countsText(result.whatIf.pass.counts)} (${supplied} supplied${native})`;
}

const ORDER: readonly Outcome[] = ['Works', 'Partial', 'Blocked'];

/** One row per repository, grouped by outcome. */
export function repositoryTable(results: readonly RepositoryResult[]): string {
  const rows = [
    '| Repository | Kind | Outcome | Tests | Pass rate | Files | Time | Peak memory | Blockers (tests or files stopped) | With PyPI wheels supplied (what-if) |',
    '|---|---|---|---|---|---|---|---|---|---|',
  ];
  for (const outcome of ORDER) {
    for (const result of results.filter((entry) => entry.outcome === outcome)) {
      rows.push(
        `| ${cell(result.name)} | ${result.group} | **${result.outcome}** | ${countsText(result.pass.counts)} | ${passRate(result.pass.counts)}% | ${filesText(result.pass.counts)} | ${seconds(result.ms)} | ${result.peakMemoryMiB} MiB | ${cell(blockersText(result, 4))} | ${cell(whatIfText(result))} |`,
      );
    }
  }
  return rows.join('\n');
}

/** How each repository was brought in and what it ran. */
export function setupTable(results: readonly RepositoryResult[], repositories: readonly Repository[]): string {
  const rows = ['| Repository | Commit | Brought in by | Installed | Not installable | What ran | CI runs |', '|---|---|---|---|---|---|---|'];
  for (const result of results) {
    const repository = repositories.find((entry) => entry.name === result.name);
    rows.push(
      `| ${cell(result.name)} | \`${result.commit.slice(0, 12)}\` | ${cell(bringInText(result))} | ${cell(result.pass.install.installed.join(', '))} | ${cell(result.pass.install.missing.join(', '))} | ${cell(result.command)} | \`${cell(repository?.ci ?? '')}\` |`,
    );
  }
  return rows.join('\n');
}

/** The ranked blockers. */
export function blockerTable(results: readonly RepositoryResult[]): string {
  const rows = ['| # | Blocker | Repositories it stops something in | Largest blocker in | Tests, files or steps stopped | Fix size | What it is | What a fix takes |', '|---|---|---|---|---|---|---|---|'];
  let rank = 0;
  for (const ranked of rankBlockers(results)) {
    if (!isSandboxBlocker(ranked.blocker)) continue;
    rank += 1;
    rows.push(
      `| ${rank} | ${ranked.blocker} | ${ranked.repositories.length} | ${ranked.first.length} | ${ranked.count} | ${ranked.info.size} | ${cell(ranked.info.what)} | ${cell(ranked.info.fix)} |`,
    );
  }
  return rows.join('\n');
}

/** One example message for each blocker, from the first repository it was seen in. */
export function blockerExamples(results: readonly RepositoryResult[]): string {
  const lines: string[] = [];
  for (const ranked of rankBlockers(results)) {
    const first = results.find((result) => result.blockers.some((blocked) => blocked.blocker === ranked.blocker));
    const example = first?.blockers.find((blocked) => blocked.blocker === ranked.blocker)?.example ?? '';
    lines.push(`- **${ranked.blocker}** (${BLOCKERS[ranked.blocker].size}), in ${first?.name ?? ''}: \`${cell(example.slice(0, 200)).replace(/`/g, "'")}\``);
  }
  return lines.join('\n');
}

export interface Headline {
  readonly total: number;
  readonly works: number;
  readonly partial: number;
  readonly blocked: number;
  readonly whatIfWorks: number;
  readonly whatIfPartial: number;
  readonly whatIfRuns: number;
}

export function headline(results: readonly RepositoryResult[]): Headline {
  // With the wheels supplied, the better of the two passes: a supplied plugin can make things worse (tqdm's pytest-timeout needs signals).
  const after = results.map((result) => (result.whatIf.kind === 'Run' && ORDER.indexOf(result.whatIf.outcome) < ORDER.indexOf(result.outcome) ? result.whatIf.outcome : result.outcome));
  return {
    total: results.length,
    works: results.filter((result) => result.outcome === 'Works').length,
    partial: results.filter((result) => result.outcome === 'Partial').length,
    blocked: results.filter((result) => result.outcome === 'Blocked').length,
    whatIfWorks: after.filter((outcome) => outcome === 'Works').length,
    whatIfPartial: after.filter((outcome) => outcome === 'Partial').length,
    whatIfRuns: results.filter((result) => result.whatIf.kind === 'Run').length,
  };
}

/** The repositories that work as shipped, as benchmark candidates. */
export function candidatesOf(results: readonly RepositoryResult[], repositories: readonly Repository[]): readonly Candidate[] {
  const out: Candidate[] = [];
  for (const result of results) {
    if (result.outcome !== 'Works') continue;
    const repository = repositories.find((entry) => entry.name === result.name);
    if (repository === undefined) continue;
    out.push({
      name: result.name,
      remote: repository.remote,
      commit: result.commit,
      command: result.command,
      tests: result.pass.counts.passed + result.pass.counts.failed + result.pass.counts.errors + result.pass.counts.skipped + result.pass.counts.xfailed + result.pass.counts.xpassed,
      ms: result.pass.ms,
    });
  }
  return out;
}
