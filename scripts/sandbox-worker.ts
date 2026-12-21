// Run behind a TLS ingress, or over an authenticated OpenSSH stdio channel.
import process from 'node:process';
import { onLines } from '../packages/hosts/host-node/src/realm/lines.ts';
import { worker } from '../packages/hosts/host-node/src/sandbox/fleet/worker.ts';
import { checkToken, workerServer } from '../packages/hosts/host-node/src/sandbox/fleet/server.ts';

if (process.argv.length !== 3) throw new Error('expected --stdio or --serve');
if (process.argv[2] === '--stdio') {
  const link = worker({
    send: line => new Promise<void>((resolve, reject) => {
      process.stdout.write(line + '\n', error => error ? reject(error) : resolve());
    }),
    close: () => process.stdin.destroy(),
  }, '');
  onLines(process.stdin, link.message, link.ended);
  process.stdout.on('error', link.ended);
  process.stdin.on('error', link.ended);
  process.once('SIGHUP', link.ended);
  process.once('SIGTERM', link.ended);
} else if (process.argv[2] === '--serve') {
  const service = workerServer(checkToken(process.env['FWA_SANDBOX_TOKEN']), Number(process.env['FWA_SANDBOX_CAPACITY'] ?? 1));
  const grace = Number(process.env['FWA_SANDBOX_DRAIN_MS'] ?? 8000);
  if (!Number.isSafeInteger(grace) || grace < 0 || grace > 3_600_000) throw new Error('invalid worker drain timeout');
  process.once('SIGTERM', () => {
    process.once('SIGTERM', service.shutdown);
    service.drain(grace);
  });
  process.once('SIGINT', service.shutdown);
  service.server.listen(Number(process.env['PORT'] ?? 8080), process.env['FWA_SANDBOX_BIND'] ?? '127.0.0.1');
} else {
  throw new Error('expected --stdio or --serve');
}
