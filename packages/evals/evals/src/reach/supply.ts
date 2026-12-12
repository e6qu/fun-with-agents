// The what-if pass's supply: pure-Python wheels from PyPI for the
// distributions the sandbox's `install` did not install, fetched and
// unpacked by the study on the host. Since `install` takes pure wheels from
// the package index itself, this finds something only where the study's
// guess of a distribution's name differs from install's request.

import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { normalizePackageName, readZipDirectory, extractZipEntry } from '@fwa/python/install';
import type { PyodideLock } from '@fwa/python/install';
import { parsePypiRelease } from './pure/codecs.ts';
import { requiredDistributions } from './pure/classify.ts';

export interface Supply {
  /** Distributions unpacked into the site directory, as name==version. */
  readonly supplied: readonly string[];
  /** Distributions found in the lock along the way, to install with the `install` tool. */
  readonly fromLock: readonly string[];
  /** Distributions with no pure-Python wheel on PyPI, or none at all. */
  readonly native: readonly string[];
}

const PURE_WHEEL = /-(py3|py2\.py3)-none-any\.whl$/;

async function fetchBytes(url: string): Promise<Uint8Array> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}

/** Unpacks a wheel's files under `site`; returns its METADATA text. */
async function unpack(wheel: Uint8Array, site: string): Promise<string> {
  const entries = readZipDirectory(wheel);
  if (!entries.ok) throw new Error(`a wheel is not a readable zip: ${entries.error.kind}`);
  let metadata = '';
  for (const entry of entries.value) {
    if (entry.kind !== 'File') continue;
    if (entry.name.includes('..') || entry.name.startsWith('/')) throw new Error(`a wheel names a path outside its directory: ${entry.name}`);
    const pieces: Uint8Array[] = [];
    const done = await extractZipEntry(wheel, entry, (piece) => {
      pieces.push(piece);
      return { ok: true, value: true };
    });
    if (!done.ok) throw new Error(`${entry.name} could not be unpacked`);
    const bytes = Buffer.concat(pieces);
    const target = join(site, entry.name);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes);
    if (/^[^/]+\.dist-info\/METADATA$/.test(entry.name)) metadata = bytes.toString('utf8');
  }
  return metadata;
}

/**
 * Fetches `wanted` and what it needs, breadth first. A name in the lock is
 * left to `install`; a name already supplied (`have`) is skipped.
 */
export async function supplyWheels(wanted: readonly string[], have: ReadonlySet<string>, lock: PyodideLock, site: string): Promise<Supply> {
  const supplied: string[] = [];
  const fromLock: string[] = [];
  const native: string[] = [];
  const seen = new Set<string>(have);
  const queue = [...wanted];
  for (let name = queue.shift(); name !== undefined; name = queue.shift()) {
    const normal = normalizePackageName(name);
    if (seen.has(normal)) continue;
    seen.add(normal);
    if (lock.packages.has(normal)) {
      fromLock.push(normal);
      continue;
    }
    const response = await fetch(`https://pypi.org/pypi/${encodeURIComponent(normal)}/json`);
    if (!response.ok) {
      native.push(`${normal} (not on PyPI)`);
      continue;
    }
    const release = parsePypiRelease(await response.text());
    if (!release.ok) throw new Error(`${normal}: ${release.error}`);
    const wheel = release.value.files.find((file) => PURE_WHEEL.test(file.filename));
    if (wheel === undefined) {
      native.push(normal);
      continue;
    }
    const bytes = await fetchBytes(wheel.url);
    const digest = createHash('sha256').update(bytes).digest('hex');
    if (digest !== wheel.sha256) throw new Error(`${wheel.filename}: the hash is not the one PyPI lists`);
    const metadata = await unpack(bytes, site);
    supplied.push(`${normal}==${release.value.version}`);
    queue.push(...requiredDistributions(metadata));
  }
  return { supplied, fromLock, native };
}
