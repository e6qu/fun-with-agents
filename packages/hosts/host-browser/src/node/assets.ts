// The files of the app origin that do not depend on how the host is served:
// the styles, what the build is made of, and the binaries the agent's Worker
// hands to the realm. `fwa-browser serve` serves them from memory, and the
// static build (`static-build.ts`) writes them out. Each binary is checked
// against its pin here, before it is served or written.

import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { Option } from '@fwa/core';
import { readSelfSources, repoRoot } from '@fwa/host-node';
import { wasiToolPins } from '@fwa/wasm-tools';
import { TYPESCRIPT_LIBRARY_FILE } from '@fwa/workspace-host/typecheck';
import { PATHS, SQLITE_WASM, selfBundle, typescriptLibrary, wasiToolPath } from '../messages/messages.ts';

/** One file of the host, by the path it is served at relative to the page. */
export interface HostFile {
  readonly contentType: string;
  readonly body: Uint8Array;
}

const TEXT = new TextEncoder();
export const JS = 'text/javascript; charset=utf-8';
export const HTML = 'text/html; charset=utf-8';
export const JSON_TYPE = 'application/json; charset=utf-8';
export const CSS = 'text/css; charset=utf-8';
const WASM = 'application/wasm';

export function textFile(contentType: string, text: string): HostFile {
  return { contentType, body: TEXT.encode(text) };
}

/** Where the page's styles are, relative to the page, and the file of the repository each is. */
export const STYLES = [
  ['ui/style.css', 'packages/ui/ui-web/static/style.css'],
  ['ui/design/tokens.css', 'packages/ui/design/styles/tokens.css'],
  ['ui/design/components.css', 'packages/ui/design/styles/components.css'],
] as const;

/**
 * The web client's own document (21.4), with `script` in place of the HTTP
 * client's, and its styles named relative to the page so that it works under
 * a base path. `head` is written at the end of the head.
 */
export function clientDocument(script: string, head: string): string {
  const template = readFileSync(join(repoRoot, 'packages/ui/ui-web/static/index.html'), 'utf8');
  const importMap = '<!--IMPORT_MAP-->\n';
  const client = '<script type="module" src="/ui/app/dom/main.ts"></script>';
  if (!template.includes(importMap) || !template.includes(client)) throw new Error('packages/ui/ui-web/static/index.html no longer has the two lines the browser host replaces');
  let page = template.replace(importMap, '').replace(client, `<script type="module" src="${script}"></script>${head === '' ? '' : `\n${head}`}`);
  for (const [served] of STYLES) {
    const absolute = `href="/${served}"`;
    if (!page.includes(absolute)) throw new Error(`packages/ui/ui-web/static/index.html no longer links /${served}`);
    page = page.replace(absolute, `href="${served}"`);
  }
  return page;
}

/** The files every way of serving the host has, by path relative to the page. */
export function sharedAppFiles(commit: (repository: string) => Option<string>): Map<string, HostFile> {
  const pyodide = dirname(createRequire(join(repoRoot, 'packages/sandbox/python/package.json')).resolve('pyodide/package.json'));
  const sqliteWasm = readFileSync(join(dirname(createRequire(join(repoRoot, 'packages/hosts/host-browser/package.json')).resolve('@sqlite.org/sqlite-wasm')), 'sqlite3.wasm'));
  if (createHash('sha256').update(sqliteWasm).digest('hex') !== SQLITE_WASM.sha256) throw new Error(`the installed sqlite3.wasm is not the pinned one (${SQLITE_WASM.version})`);
  const typescript = createRequire(join(repoRoot, 'package.json')).resolve('typescript/lib/typescript.js');
  // The library files beside the compiler, which the type checker reads (30.3): the same ones a realm on Node is given.
  const libraries = readdirSync(dirname(typescript))
    .filter((name) => TYPESCRIPT_LIBRARY_FILE.test(name))
    .sort()
    .map((name) => ({ name, text: readFileSync(join(dirname(typescript), name), 'utf8') }));
  const self = readSelfSources('browser', commit);
  const file = (contentType: string, path: string): HostFile => ({ contentType, body: readFileSync(path) });

  const files = new Map<string, HostFile>([
    ...STYLES.map(([served, source]): [string, HostFile] => [served, file(CSS, join(repoRoot, source))]),
    [PATHS.self, textFile(JSON_TYPE, selfBundle.encode(self))],
    [PATHS.sqliteWasm, { contentType: WASM, body: sqliteWasm }],
    [PATHS.quickjsWasm, file(WASM, join(repoRoot, 'packages/sandbox/wasm-tools/dist/quickjs.wasm'))],
    [PATHS.pyodideWasm, file(WASM, join(pyodide, 'pyodide.asm.wasm'))],
    [PATHS.pyodideStdlib, file('application/zip', join(pyodide, 'python_stdlib.zip'))],
    [PATHS.pyodideLock, file(JSON_TYPE, join(pyodide, 'pyodide-lock.json'))],
    [PATHS.typescript, file(JS, typescript)],
    [PATHS.typescriptLibrary, textFile(JSON_TYPE, typescriptLibrary.encode(libraries))],
  ]);
  // The WASI tools `run_command` runs (D5), as this build pins them. The realm checks each again when it starts.
  for (const tool of wasiToolPins) {
    const wasm = readFileSync(join(repoRoot, `packages/sandbox/wasm-tools/dist/${tool.name}.wasm`));
    if (createHash('sha256').update(wasm).digest('hex') !== tool.sha256) throw new Error(`packages/sandbox/wasm-tools/dist/${tool.name}.wasm is not the pinned binary (${tool.version})`);
    files.set(wasiToolPath(tool.name), { contentType: WASM, body: wasm });
  }
  return files;
}
