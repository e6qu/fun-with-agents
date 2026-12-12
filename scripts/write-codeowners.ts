// Writes .github/CODEOWNERS from the protected paths; `packages/agent/self/test/codeowners.test.ts`
// fails when the file differs. Run with: node scripts/write-codeowners.ts

import { writeFileSync } from 'node:fs';
import { REPOSITORY_OWNER, codeownersText } from '../packages/agent/self/src/protected-paths/codeowners.ts';
import { PROTECTED_PATHS } from '../packages/agent/self/src/protected-paths/protected-paths.ts';

writeFileSync(new URL('../.github/CODEOWNERS', import.meta.url), codeownersText(PROTECTED_PATHS, REPOSITORY_OWNER));
