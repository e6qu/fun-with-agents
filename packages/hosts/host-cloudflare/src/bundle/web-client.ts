// The web client as the Cloudflare host ships it (Node-side, at build time;
// design 21.4). The platform serves static files itself (Workers Static
// Assets): the client's code and stylesheets are such files, written to a
// directory the deployment uploads. A file's type there comes from its name,
// so the client's TypeScript is bundled into JavaScript, and every file is
// named by its content and kept by browsers for a year, its `_headers` say.
//
// The page is not a static file: the agent's Worker sends it at each
// session's address, with its content security policy, so it is built here
// and becomes part of the deployment module.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hashBytes } from '@fwa/core';
import { WEB_CLIENT_ENTRY, WEB_CLIENT_STYLES, repoRoot, webClientPage, webClientPolicy, webClientTemplate } from '@fwa/host-node';
import * as esbuild from 'esbuild';
import { headersFileText } from '../assets/headers-file.ts';

/** Where the client's files are served from, under the assets' root. */
const MOUNT = 'ui';
/** The page's entry module: the web client over a session's socket (`page/main.ts`). */
const ENTRY = fileURLToPath(new URL('../page/main.ts', import.meta.url));

/** The page the Worker sends at a session's address, and the policy it is sent with. */
export interface WebClientPage {
  readonly html: string;
  readonly contentSecurityPolicy: string;
}

/** The headers of every file of the client: each is named by its content, so none ever changes. */
export const WEB_CLIENT_HEADERS = [
  {
    pattern: `/${MOUNT}/*`,
    headers: [
      ['cache-control', 'public, max-age=31536000, immutable'],
      ['x-content-type-options', 'nosniff'],
    ],
  },
] as const;

function contentName(name: string, bytes: Uint8Array, extension: string): string {
  return `${MOUNT}/${name}-${hashBytes(bytes).slice(0, 16)}${extension}`;
}

/**
 * Writes the client's files to `assets`, with their `_headers`, and returns
 * the page that loads them: marked to open the session's socket with a ticket
 * (`data-channel="ticket"`), with no import map, since the bundle has no bare
 * imports left.
 */
export async function buildWebClient(assets: string, minify: boolean): Promise<WebClientPage> {
  mkdirSync(join(assets, MOUNT), { recursive: true });
  const result = await esbuild.build({
    entryPoints: [ENTRY],
    // Paths in the bundle, and in its metadata, are the repository's.
    absWorkingDir: repoRoot,
    outdir: join(assets, MOUNT),
    bundle: true,
    // The views the page loads only when they are opened stay files of their own.
    splitting: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2023',
    entryNames: '[name]-[hash]',
    chunkNames: 'chunk-[hash]',
    write: false,
    metafile: true,
    minify,
    logLevel: 'silent',
    legalComments: 'none',
  });
  for (const output of result.outputFiles) {
    mkdirSync(dirname(output.path), { recursive: true });
    writeFileSync(output.path, output.contents);
  }
  const entry = Object.entries(result.metafile.outputs).find(([, output]) => output.entryPoint !== undefined && join(repoRoot, output.entryPoint) === ENTRY);
  if (entry === undefined) throw new Error(`bundling the web client gave no file for ${relative(repoRoot, ENTRY)}`);
  const served = `/${relative(assets, join(repoRoot, entry[0])).split('\\').join('/')}`;

  let template = webClientTemplate().replace(`src="${WEB_CLIENT_ENTRY}"`, `src="${served}"`);
  for (const style of WEB_CLIENT_STYLES) {
    const bytes = readFileSync(style.file);
    const name = contentName(style.path.slice(style.path.lastIndexOf('/') + 1).replace(/\.css$/, ''), bytes, '.css');
    writeFileSync(join(assets, name), bytes);
    template = template.replace(`href="${style.path}"`, `href="/${name}"`);
  }
  writeFileSync(join(assets, '_headers'), headersFileText(WEB_CLIENT_HEADERS));

  const html = webClientPage(template, { channel: 'ticket' }, '');
  return { html, contentSecurityPolicy: webClientPolicy(html) };
}
