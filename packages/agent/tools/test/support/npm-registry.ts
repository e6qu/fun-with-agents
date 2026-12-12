// Test support: a stand-in npm registry, served in process.
//
// Packages are described here, their tarballs are built here (tar, then gzip,
// as `npm pack` makes them), and a `fetch` function answers the two requests
// install makes of a registry: a package's abbreviated packument, and a
// tarball. It is given to a session as its network, under the real egress
// proxy, so no test opens a connection. `serveOverHttp` serves the same
// registry on 127.0.0.1, for real npm to install from, so the layouts can be
// compared.

import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { gzipSync } from 'node:zlib';

export interface FixturePackage {
  readonly name: string;
  readonly version: string;
  readonly dependencies?: { readonly [name: string]: string };
  readonly optionalDependencies?: { readonly [name: string]: string };
  readonly peerDependencies?: { readonly [name: string]: string };
  readonly peerDependenciesMeta?: { readonly [name: string]: { readonly optional?: boolean } };
  /** The packages its tarball brings under `node_modules`; their files go in `files`. */
  readonly bundleDependencies?: readonly string[];
  readonly scripts?: { readonly [name: string]: string };
  readonly bin?: string | { readonly [name: string]: string };
  readonly gypfile?: boolean;
  readonly os?: readonly string[];
  readonly cpu?: readonly string[];
  readonly deprecated?: string;
  /** Files besides `package.json`, by path inside the package. */
  readonly files?: { readonly [path: string]: string };
  /** Entries written as they are, after the files: links and the like. */
  readonly raw?: readonly TarEntry[];
}

export interface TarEntry {
  readonly path: string;
  readonly type: '0' | '1' | '2' | '5' | 'x' | 'L';
  readonly content?: Uint8Array;
  readonly mode?: number;
  readonly linkname?: string;
}

const encoder = new TextEncoder();

function field(header: Uint8Array, offset: number, length: number, text: string): void {
  header.set(encoder.encode(text).subarray(0, length), offset);
}

function octal(header: Uint8Array, offset: number, length: number, value: number): void {
  field(header, offset, length, `${value.toString(8).padStart(length - 1, '0')}\0`);
}

/** One ustar header and its content, padded to blocks. A name longer than 100 bytes is split into prefix and name. */
function entry(item: TarEntry): Uint8Array[] {
  const content = item.content ?? new Uint8Array(0);
  const header = new Uint8Array(512);
  let name = item.path;
  let prefix = '';
  if (encoder.encode(name).length > 100) {
    const cut = name.lastIndexOf('/', name.length - 2);
    prefix = name.slice(0, cut);
    name = name.slice(cut + 1);
  }
  field(header, 0, 100, name);
  octal(header, 100, 8, item.mode ?? (item.type === '5' ? 0o755 : 0o644));
  octal(header, 108, 8, 0);
  octal(header, 116, 8, 0);
  octal(header, 124, 12, content.length);
  octal(header, 136, 12, 499162500);
  field(header, 148, 8, '        ');
  field(header, 156, 1, item.type);
  field(header, 157, 100, item.linkname ?? '');
  field(header, 257, 6, 'ustar\0');
  field(header, 263, 2, '00');
  field(header, 345, 155, prefix);
  let sum = 0;
  for (const byte of header) sum += byte;
  field(header, 148, 8, `${sum.toString(8).padStart(6, '0')}\0 `);
  const padded = new Uint8Array(Math.ceil(content.length / 512) * 512);
  padded.set(content);
  return [header, padded];
}

/** A tar archive of these entries, ended as tar ends one. */
export function tar(entries: readonly TarEntry[]): Uint8Array {
  const parts = entries.flatMap(entry);
  parts.push(new Uint8Array(1024));
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** The `package.json` a fixture package carries. */
export function manifestOf(pkg: FixturePackage): string {
  const { files: _files, raw: _raw, deprecated: _deprecated, ...rest } = pkg;
  return `${JSON.stringify(rest, null, 2)}\n`;
}

/** The package's tarball, as `npm pack` lays it out: everything under `package/`. */
export function tarballOf(pkg: FixturePackage): Uint8Array {
  const entries: TarEntry[] = [{ path: 'package/package.json', type: '0', content: encoder.encode(manifestOf(pkg)) }];
  for (const [path, text] of Object.entries(pkg.files ?? {})) entries.push({ path: `package/${path}`, type: '0', content: encoder.encode(text), mode: path.startsWith('bin/') ? 0o755 : 0o644 });
  entries.push(...(pkg.raw ?? []));
  return new Uint8Array(gzipSync(tar(entries)));
}

export function integrityOf(bytes: Uint8Array): string {
  return `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
}

function fileName(name: string, version: string): string {
  return `${name.slice(name.indexOf('/') + 1)}-${version}.tgz`;
}

export interface RegistryOptions {
  /** `dist-tags.latest` by name, when it is not the highest version. */
  readonly latest?: { readonly [name: string]: string };
  /** Packages whose tarball is served with other bytes than its integrity names. */
  readonly tampered?: readonly string[];
}

export interface StandInRegistry {
  /** Answers requests to `https://<host>/`. */
  readonly fetch: typeof fetch;
  /** Every URL asked for, in order. */
  readonly requests: string[];
  readonly tarball: (name: string, version: string) => Uint8Array;
  readonly tarballUrl: (base: string, name: string, version: string) => string;
  /** The abbreviated packument of a name, with tarballs under `base`. */
  readonly packument: (base: string, name: string) => string | undefined;
  /** Answers one path of the registry, with tarballs under `base`. */
  readonly answer: (base: string, path: string) => { readonly status: number; readonly type: string; readonly body: Uint8Array };
}

export function standInRegistry(host: string, packages: readonly FixturePackage[], options: RegistryOptions = {}): StandInRegistry {
  const tarballs = new Map<string, Uint8Array>();
  const byName = new Map<string, FixturePackage[]>();
  for (const pkg of packages) {
    tarballs.set(`${pkg.name}@${pkg.version}`, tarballOf(pkg));
    byName.set(pkg.name, [...(byName.get(pkg.name) ?? []), pkg]);
  }
  const tarball = (name: string, version: string): Uint8Array => {
    const found = tarballs.get(`${name}@${version}`);
    if (found === undefined) throw new Error(`no fixture package ${name}@${version}`);
    return found;
  };
  const tarballUrl = (base: string, name: string, version: string): string => `${base}${name}/-/${fileName(name, version)}`;
  const packument = (base: string, name: string): string | undefined => {
    const versions = byName.get(name);
    if (versions === undefined) return undefined;
    const out: { [version: string]: unknown } = {};
    for (const pkg of versions) {
      const bytes = tarball(pkg.name, pkg.version);
      const hasInstallScript = ['preinstall', 'install', 'postinstall'].some((script) => pkg.scripts?.[script] !== undefined) || pkg.gypfile === true;
      out[pkg.version] = {
        name: pkg.name,
        version: pkg.version,
        ...(pkg.dependencies === undefined ? {} : { dependencies: pkg.dependencies }),
        ...(pkg.optionalDependencies === undefined ? {} : { optionalDependencies: pkg.optionalDependencies }),
        ...(pkg.peerDependencies === undefined ? {} : { peerDependencies: pkg.peerDependencies }),
        ...(pkg.peerDependenciesMeta === undefined ? {} : { peerDependenciesMeta: pkg.peerDependenciesMeta }),
        ...(pkg.bundleDependencies === undefined ? {} : { bundleDependencies: pkg.bundleDependencies }),
        ...(pkg.bin === undefined ? {} : { bin: pkg.bin }),
        ...(pkg.os === undefined ? {} : { os: pkg.os }),
        ...(pkg.cpu === undefined ? {} : { cpu: pkg.cpu }),
        ...(pkg.deprecated === undefined ? {} : { deprecated: pkg.deprecated }),
        ...(hasInstallScript ? { hasInstallScript: true } : {}),
        dist: { tarball: tarballUrl(base, pkg.name, pkg.version), integrity: integrityOf(bytes), shasum: createHash('sha1').update(bytes).digest('hex') },
      };
    }
    const highest = [...versions].sort((a, b) => compareSimple(a.version, b.version)).at(-1)?.version ?? '';
    return JSON.stringify({ name, 'dist-tags': { latest: options.latest?.[name] ?? highest }, versions: out, modified: '2024-01-02T03:04:05.000Z' });
  };
  const answer = (base: string, path: string): { status: number; type: string; body: Uint8Array } => {
    const notFound = { status: 404, type: 'application/json', body: encoder.encode('{"error":"Not found"}') };
    const tarballPath = /^\/((?:@[^/]+\/)?[^/@][^/]*)\/-\/([^/]+)$/.exec(path);
    if (tarballPath !== null) {
      const name = tarballPath[1] ?? '';
      for (const pkg of byName.get(name) ?? []) {
        if (fileName(name, pkg.version) !== tarballPath[2]) continue;
        const bytes = tarball(name, pkg.version);
        const body = options.tampered?.includes(name) === true ? new Uint8Array([...bytes.subarray(0, bytes.length - 1), (bytes[bytes.length - 1] ?? 0) ^ 1]) : bytes;
        return { status: 200, type: 'application/octet-stream', body };
      }
      return notFound;
    }
    const name = decodeURIComponent(path.slice(1));
    const text = packument(base, name);
    return text === undefined ? notFound : { status: 200, type: 'application/vnd.npm.install-v1+json', body: encoder.encode(text) };
  };
  const requests: string[] = [];
  const base = `https://${host}/`;
  const fetchFn: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    requests.push(url.href);
    if (url.host !== host || (init?.method ?? 'GET') !== 'GET') return new Response('not here', { status: 404 });
    const answered = answer(base, url.pathname);
    return new Response(answered.body, { status: answered.status, headers: { 'content-type': answered.type } });
  };
  return { fetch: fetchFn, requests, tarball, tarballUrl, packument, answer };
}

/** Orders plain `x.y.z` versions, which is all the fixtures use for their highest. */
function compareSimple(a: string, b: string): number {
  const pa = a.split(/[.-]/).map(Number);
  const pb = b.split(/[.-]/).map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  return 0;
}

/** Serves the registry on 127.0.0.1 over plain HTTP, for real npm. */
export async function serveOverHttp(registry: StandInRegistry): Promise<{ readonly url: string; readonly close: () => Promise<void> }> {
  let base = '';
  const server: Server = createServer((request, response) => {
    const answered = registry.answer(base, new URL(request.url ?? '/', base).pathname);
    response.writeHead(answered.status, { 'content-type': answered.type, 'content-length': String(answered.body.length) });
    response.end(answered.body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('the stand-in registry has no port');
  base = `http://127.0.0.1:${address.port}/`;
  return { url: base, close: () => new Promise((resolve) => server.close(() => resolve())) };
}
