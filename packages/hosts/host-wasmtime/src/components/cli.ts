// `node packages/hosts/host-wasmtime/src/components/cli.ts <directory>`: builds the
// shipped components into the directory and says what they measure. The
// host, `host/host.py`, runs them.

import { nodeHost } from '@fwa/host-node';
import { ENTRIES, buildComponents } from './build.ts';

const out = process.argv[2];
if (out === undefined) {
  process.stderr.write('usage: components/cli.ts <directory>\n');
  process.exit(2);
}
const built = await buildComponents(out, ENTRIES, nodeHost().commit);
process.stdout.write(`${JSON.stringify(built, null, 2)}\n`);
