// A stand-in, in local workerd, for the platform's Workers Static Assets: the
// `ASSETS` binding of the agent's Worker when the host runs on this machine
// (`bundle/workerd-config.ts`). It is not deployed; on Cloudflare the platform
// serves the same directory itself.
//
// It serves the directory the build wrote, through a workerd disk service, as
// the platform does what this build needs of it: GET and HEAD only, a file's
// type from its extension, the headers its `_headers` file names for each
// path, and 404 for anything that is not a file there, `_headers` itself
// included.

import { headersFor, parseHeadersFile } from './headers-file.ts';
import type { HeaderRule } from './headers-file.ts';

interface AssetsEnv {
  /** The directory, as a workerd disk service: GET answers a file's bytes, or 404. */
  readonly FILES: { readonly fetch: (request: Request) => Promise<Response> };
}

/** The types of the files the build writes, by extension. Any other file is served as bytes. */
const TYPES: { readonly [extension: string]: string } = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.json': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
};

const HEADERS_FILE = '/_headers';

let rules: Promise<readonly HeaderRule[]> | undefined;

async function readRules(env: AssetsEnv): Promise<readonly HeaderRule[]> {
  const answer = await env.FILES.fetch(new Request(`http://assets${HEADERS_FILE}`));
  if (answer.status === 404) return [];
  if (!answer.ok) throw new Error(`the assets' ${HEADERS_FILE} could not be read: ${answer.status}`);
  return parseHeadersFile(await answer.text());
}

function notFound(): Response {
  return new Response('not found', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } });
}

export default {
  async fetch(request: Request, env: AssetsEnv): Promise<Response> {
    if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('only GET and HEAD', { status: 405, headers: { allow: 'GET, HEAD' } });
    const path = new URL(request.url).pathname;
    if (path === HEADERS_FILE || path.endsWith('/')) return notFound();
    const file = await env.FILES.fetch(new Request(`http://assets${path}`));
    if (file.status === 404) {
      await file.body?.cancel();
      return notFound();
    }
    if (!file.ok) throw new Error(`the asset ${path} could not be read: ${file.status}`);
    // Read once; a read that failed is tried again by the next request.
    rules ??= readRules(env).catch((cause: unknown) => {
      rules = undefined;
      throw cause;
    });
    const extension = /\.[A-Za-z0-9]+$/.exec(path)?.[0] ?? '';
    const headers = new Headers({ 'content-type': TYPES[extension] ?? 'application/octet-stream' });
    for (const [name, value] of headersFor(await rules, path)) headers.append(name, value);
    if (request.method === 'HEAD') {
      await file.body?.cancel();
      return new Response(null, { headers });
    }
    return new Response(file.body, { headers });
  },
};
