// What pi's `RpcClient` starts in place of pi, for `pi-rpc-client.test.ts`.
// The client always runs `node <cliPath> --mode rpc [arguments]`, and `fwa`
// has no `--mode`: this file takes `--mode rpc` off, runs the command line as
// `fwa rpc --dialect pi [arguments]`, and loads the scripted model first, as
// `node --import fake-anthropic.ts` does for the other tests. Not a test file.

import { resolve } from 'node:path';
import process from 'node:process';

const CLI = resolve(import.meta.dirname, '../src/cli/cli.ts');

const [flag, mode, ...rest] = process.argv.slice(2);
if (flag !== '--mode' || mode !== 'rpc') {
  process.stderr.write(`pi-rpc-launcher: started as ${JSON.stringify(process.argv.slice(2))}; pi's RpcClient starts it with --mode rpc first\n`);
  process.exit(2);
}
await import('./fake-anthropic.ts');
process.argv = [process.argv[0] ?? process.execPath, CLI, 'rpc', '--dialect', 'pi', ...rest];
await import(CLI);
