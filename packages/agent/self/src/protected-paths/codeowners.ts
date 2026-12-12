// `.github/CODEOWNERS` from the protected paths: GitHub asks the owner to review a pull request
// touching any of them, read from the base branch, whatever the pull request's workflows do (18.4).
// GitHub matches case-sensitively where `protectionOf` does not, so the protected-path check still
// decides; this is its backstop.

import type { ProtectedEntry } from './protected-paths.ts';

/** The account that owns this repository, and so reviews its protected paths. */
export const REPOSITORY_OWNER = 'e6qu';

export function codeownersText(entries: readonly ProtectedEntry[], owner: string): string {
  const lines = entries.map((entry) => `${entry.pattern.startsWith('**/') ? entry.pattern : `/${entry.pattern}`} @${owner}`);
  return `# Written by scripts/write-codeowners.ts from packages/agent/self/src/protected-paths/protected-paths.ts.\n${lines.join('\n')}\n`;
}
