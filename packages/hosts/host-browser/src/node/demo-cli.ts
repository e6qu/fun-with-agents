// Builds the demo the project's site serves at `/demo/` (DESIGN 32.4):
//   node packages/hosts/host-browser/src/node/demo-cli.ts --out build/demo --app-origin https://e6qu.github.io
// Both options are required. The site's build copies the directory in.

import process from 'node:process';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { nodeHost } from '@fwa/host-node';
import { buildStaticDemo } from './static-build.ts';

const { values } = parseArgs({ options: { out: { type: 'string' }, 'app-origin': { type: 'string' } }, strict: true, allowPositionals: false });
const out = values.out;
const appOrigin = values['app-origin'];
if (out === undefined || appOrigin === undefined) {
  process.stderr.write('usage: demo-cli.ts --out <directory> --app-origin <the origin the site is served from>\n');
  process.exit(2);
}
const files = await buildStaticDemo({ out: resolve(out), appOrigin, commit: nodeHost().commit });
process.stdout.write(`wrote the demo, ${files} files, to ${out} for ${appOrigin}\n`);
