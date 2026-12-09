// The test's side of git-kill-driver.ts: a git remote served on a loopback
// address, for an agent process that cannot run git or read the remote's
// repository itself (on Deno it is given neither). Each answer says which of
// the two requests a kill is placed after it served, if either.

import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

/** The header that carries the URL the agent asked for to the remote. */
export const RELAYED_URL = 'x-fixture-url';
/** The header on an answer that names what the remote served: `git-receive-pack`, `git-upload-pack:fetch`, or nothing. */
export const SERVED = 'x-fixture-served';

/** What a request to a git remote is, for a kill placed after it. */
export function servedAs(url: string, body: Uint8Array): string {
  if (url.endsWith('/git-receive-pack')) return 'git-receive-pack';
  if (url.endsWith('/git-upload-pack') && new TextDecoder().decode(body).includes('command=fetch')) return 'git-upload-pack:fetch';
  return '';
}

/** Serves `remote` on a loopback port until closed. */
export async function relayRemote(remote: typeof fetch): Promise<{ readonly address: string; readonly close: () => Promise<void> }> {
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      void (async () => {
        const url = request.headers[RELAYED_URL];
        if (typeof url !== 'string') {
          response.writeHead(400).end('no URL was relayed');
          return;
        }
        const headers = new Headers();
        for (const [name, value] of Object.entries(request.headers)) {
          if (name === RELAYED_URL || name === 'host' || name === 'connection' || name === 'content-length' || name === 'transfer-encoding' || value === undefined) continue;
          headers.set(name, Array.isArray(value) ? value.join(', ') : value);
        }
        const body = new Uint8Array(Buffer.concat(chunks));
        const method = request.method ?? 'GET';
        const answer = await remote(url, { method, headers, ...(method === 'GET' ? {} : { body }) });
        const bytes = Buffer.from(await answer.arrayBuffer());
        const out: Record<string, string> = { [SERVED]: answer.ok ? servedAs(url, body) : '' };
        answer.headers.forEach((value, name) => {
          if (name !== 'content-length') out[name] = value;
        });
        response.writeHead(answer.status, out).end(bytes);
      })().catch((cause: unknown) => response.writeHead(500).end(cause instanceof Error ? cause.message : 'the remote failed'));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    address: `127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
