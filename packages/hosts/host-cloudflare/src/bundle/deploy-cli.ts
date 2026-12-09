// Writes a deployment of the Cloudflare host (USAGE, "Cloudflare"):
//   node packages/hosts/host-cloudflare/src/bundle/deploy-cli.ts --out ./cloudflare --config examples/config.claude.json \
//     --agent-name fwa-agent --egress-name fwa-egress --address workers.dev --wheels <directory of the lock file's wheels> \
//     --follow-queue 1000 --max-request-bytes 4000000 --max-concurrent 8
// Every option is required. `--address` is `workers.dev` or `custom-domain:<hostname>`. It deploys nothing: it says
// what to run, with the owner's account and the package's pinned Wrangler, to deploy what it wrote.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';
import { parseArgs } from 'node:util';
import { nodeHost, repoRoot } from '@fwa/host-node';
import { wranglerScript, writeDeployment } from './deploy.ts';
import type { AgentAddress } from './deploy.ts';

const USAGE =
  'usage: deploy-cli.ts --out <a directory that does not exist> --config <configuration file> --agent-name <Worker name> --egress-name <Worker name> ' +
  '--address workers.dev|custom-domain:<hostname> --wheels <directory> --follow-queue <frames> --max-request-bytes <bytes> --max-concurrent <calls>\n';

function refuse(problem: string): never {
  process.stderr.write(`${problem}\n${USAGE}`);
  process.exit(2);
}

function count(text: string | undefined, name: string): number {
  if (text === undefined || !/^[1-9][0-9]{0,9}$/.test(text)) refuse(`--${name} is a whole number of at least 1`);
  return Number(text);
}

function address(text: string | undefined): AgentAddress {
  if (text === 'workers.dev') return { kind: 'WorkersDev' };
  if (text !== undefined && text.startsWith('custom-domain:')) return { kind: 'CustomDomain', hostname: text.slice('custom-domain:'.length) };
  refuse('--address is workers.dev or custom-domain:<hostname>');
}

const { values } = parseArgs({
  options: {
    out: { type: 'string' },
    config: { type: 'string' },
    'agent-name': { type: 'string' },
    'egress-name': { type: 'string' },
    address: { type: 'string' },
    wheels: { type: 'string' },
    'follow-queue': { type: 'string' },
    'max-request-bytes': { type: 'string' },
    'max-concurrent': { type: 'string' },
  },
  strict: true,
  allowPositionals: false,
});
const required = (name: 'out' | 'config' | 'agent-name' | 'egress-name' | 'wheels'): string => values[name] ?? refuse(`--${name} is required`);

const written = writeDeployment({
  out: resolve(required('out')),
  agentName: required('agent-name'),
  egressName: required('egress-name'),
  address: address(values.address),
  configText: readFileSync(required('config'), 'utf8'),
  wheels: resolve(required('wheels')),
  followQueue: count(values['follow-queue'], 'follow-queue'),
  maxRequestBytes: count(values['max-request-bytes'], 'max-request-bytes'),
  maxConcurrent: count(values['max-concurrent'], 'max-concurrent'),
  commit: nodeHost().commit(repoRoot),
});
// A configuration or a build this host refuses is said as it is, with no stack: nothing was written.
const deployment = await written.catch((cause: unknown) => {
  process.stderr.write(`no deployment was written: ${cause instanceof Error ? cause.message : String(cause)}\n`);
  process.exit(1);
});

const wrangler = wranglerScript();
const steps = deployment.workers.map(
  (worker) => `  node ${wrangler} deploy --config ${worker.config} --secrets-file <a JSON file of ${worker.secrets.join(', ')}>\n`,
);
process.stdout.write(
  `wrote the deployment to ${required('out')}. To deploy it with your account (CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN), run in order:\n${steps.join('')}` +
    'Each secrets file is a JSON object of names to values, kept out of the repository and removed after. CLIENT_TOKEN and EGRESS_TOKEN are each at least ' +
    '32 characters, and EGRESS_TOKEN is the same value in both files. A later deploy keeps the secrets already set.\n',
);
