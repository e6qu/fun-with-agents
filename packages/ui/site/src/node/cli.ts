// Builds the site (DESIGN 32.4):
//   node packages/ui/site/src/node/cli.ts --out build/site --storybook build/storybook
// Both options are required. The documents are read from the repository this
// file is in.

import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { buildSite } from './site.ts';

const REPOSITORY = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..');

const { values } = parseArgs({ options: { out: { type: 'string' }, storybook: { type: 'string' } }, strict: true, allowPositionals: false });
if (values.out === undefined || values.storybook === undefined) {
  process.stderr.write('usage: cli.ts --out <directory> --storybook <directory of the Storybook build>\n');
  process.exit(2);
}

const report = await buildSite({ repository: REPOSITORY, out: resolve(values.out), storybook: resolve(values.storybook) });
const diagrams = report.pages.reduce((total, page) => total + page.rendered.diagrams, 0);
process.stdout.write(`wrote ${report.files} files to ${values.out}: ${report.pages.length} documents with ${diagrams} diagrams, the presentation page and Storybook\n`);
