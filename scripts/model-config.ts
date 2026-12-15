// Build one complete starter configuration without reading any credential.
import { readFileSync } from 'node:fs';
import process from 'node:process';
import { modelConfig } from '../packages/hosts/host-node/src/session/model-config.ts';

export { modelConfig };

if (import.meta.main) {
  const [file, variable, auth, ...rest] = process.argv.slice(2);
  if (!file || (variable && !auth) || rest.length) {
    process.stderr.write('usage: node scripts/model-config.ts <model.json> [<KEY_VARIABLE> <bearer|api-key|x-api-key>]\n');
    process.exitCode = 2;
  } else {
    try {
      process.stdout.write(modelConfig(readFileSync(file, 'utf8'), variable, auth));
    } catch (error) {
      process.stderr.write(`model-config: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 2;
    }
  }
}
