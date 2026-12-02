// The evaluation commands on Node.
// usage: node packages/evals/evals/protected/harness/cli-node.ts <run | compare | report | summary | verdict | proposal> <options>

import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { nodeHost } from '@fwa/host-node';
import { anthropicProvider } from '@fwa/provider-anthropic';
import { openaiProvider } from '@fwa/provider-openai';
import { main } from './cli.ts';

const code = await main(process.argv.slice(2), {
  host: nodeHost(),
  launch: (module, args) => ({ command: process.execPath, args: ['--no-warnings', module, ...args] }),
  repository: resolve(dirname(fileURLToPath(import.meta.url)), '../../../../..'),
  revision: (repository) => {
    const git = (args: readonly string[]): string => execFileSync('git', [...args], { cwd: repository, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const commit = git(['rev-parse', 'HEAD']);
    return git(['status', '--porcelain']) === '' ? commit : `${commit}-dirty`;
  },
  environment: process.env,
  fetch: globalThis.fetch,
  providers: [anthropicProvider(), openaiProvider()],
  now: () => Date.now(),
  print: (line) => process.stdout.write(`${line}\n`),
});
// Sessions opened for grading leave timers behind; the commands are done when `main` returns.
process.exit(code);
