// The TypeScript compiler a realm on Node or Deno is given: the compiler this
// repository is itself checked with (22.7), and the library declaration files
// that ship beside it, which the type checker reads (30.3). Each file is named:
// the realm is granted these and not the directory they are in.

import { readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
// The checker's own module, not the realm's entry: the agent's process lists these files and must not load the realm.
import { TYPESCRIPT_LIBRARY_FILE } from '@fwa/workspace-host/typecheck';
import type { RealmOptions } from './realm-options.ts';

export function typescriptCompiler(repository: string): RealmOptions['typescript'] {
  const source = createRequire(join(repository, 'package.json')).resolve('typescript/lib/typescript.js');
  const directory = dirname(source);
  const libraries = readdirSync(directory)
    .filter((name) => TYPESCRIPT_LIBRARY_FILE.test(name))
    .sort()
    .map((name) => join(directory, name));
  return { kind: 'Compiler', source, libraries };
}
