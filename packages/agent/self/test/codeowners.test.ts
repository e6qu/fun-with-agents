import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { PROTECTED_PATHS, REPOSITORY_OWNER, codeownersText, protectionOf } from '../src/index.ts';

test('18.4: .github/CODEOWNERS names the owner for every protected path, as scripts/write-codeowners.ts writes it', () => {
  const written = readFileSync(new URL('../../../../.github/CODEOWNERS', import.meta.url), 'utf8');
  assert.equal(written, codeownersText(PROTECTED_PATHS, REPOSITORY_OWNER), 'run node scripts/write-codeowners.ts');
});

test('18.4: CODEOWNERS and the script that writes it are protected themselves', () => {
  for (const path of ['.github/CODEOWNERS', 'scripts/write-codeowners.ts', 'packages/agent/self/src/protected-paths/codeowners.ts']) {
    assert.equal(protectionOf(PROTECTED_PATHS, path).kind, 'Protected', path);
  }
});

test('18.4: a CODEOWNERS line is anchored at the root unless its pattern starts with **/', () => {
  const lines = codeownersText([
    { pattern: 'packages/egress/egress/**', covers: 'egress', agent: 'NeedsOwner' },
    { pattern: '**/*.lock', covers: 'dependencies', agent: 'NeedsOwner' },
  ], 'someone').split('\n').slice(1, 3);
  assert.deepEqual(lines, ['/packages/egress/egress/** @someone', '**/*.lock @someone']);
});
