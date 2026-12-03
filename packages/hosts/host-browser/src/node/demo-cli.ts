// Builds the demo the project's site serves at `/demo/` (DESIGN 32.4):
//   node packages/hosts/host-browser/src/node/demo-cli.ts --out build/demo --app-origin https://e6qu.github.io --stored-workspace-bytes 67108864
// Every option is required. The site's build copies the directory in.

import process from 'node:process';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { nodeHost } from '@fwa/host-node';
import { buildStaticDemo } from './static-build.ts';

const { values } = parseArgs({ options: { out: { type: 'string' }, 'app-origin': { type: 'string' }, 'stored-workspace-bytes': { type: 'string' } }, strict: true, allowPositionals: false });
const out = values.out;
const appOrigin = values['app-origin'];
const storedWorkspaceBytes = values['stored-workspace-bytes'];
if (out === undefined || appOrigin === undefined || storedWorkspaceBytes === undefined || !/^[1-9][0-9]*$/.test(storedWorkspaceBytes)) {
  process.stderr.write('usage: demo-cli.ts --out <directory> --app-origin <the origin the site is served from> --stored-workspace-bytes <the largest workspace kept in a browser>\n');
  process.exit(2);
}
const files = await buildStaticDemo({ out: resolve(out), appOrigin, commit: nodeHost().commit, storedWorkspaceBytes: Number(storedWorkspaceBytes) });
process.stdout.write(`wrote the demo, ${files} files, to ${out} for ${appOrigin}\n`);
