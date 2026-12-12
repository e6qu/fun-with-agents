// The wire form of a package index's project page in the JSON form of the
// simple repository API (PEP 691). Fields this program does not use are
// accepted and dropped, since the API adds fields within its major version.

import { parseError, parseJson } from '@fwa/codec';
import type { Codec, ParseError } from '@fwa/codec';
import { err, ok, Sha256 } from '@fwa/core';
import type { Result } from '@fwa/core';

export interface IndexFile {
  readonly fileName: string;
  /** As the index gives it: absolute, or relative to the project page. */
  readonly url: string;
  readonly sha256: Sha256 | undefined;
  readonly requiresPython: string | undefined;
  readonly yanked: boolean;
}

export interface ProjectPage {
  readonly name: string;
  readonly files: readonly IndexFile[];
}

type Bag = { readonly [key: string]: unknown };

function isBag(input: unknown): input is Bag {
  return typeof input === 'object' && input !== null && !Array.isArray(input);
}

function readFile(input: unknown, path: string): Result<IndexFile, ParseError> {
  if (!isBag(input)) return err(parseError(path, 'a structure', input));
  const { filename, url, hashes } = input;
  if (typeof filename !== 'string') return err(parseError(`${path}.filename`, 'text', filename));
  if (typeof url !== 'string') return err(parseError(`${path}.url`, 'text', url));
  if (!isBag(hashes)) return err(parseError(`${path}.hashes`, 'a structure', hashes));
  const sha = hashes['sha256'];
  let sha256: Sha256 | undefined;
  if (sha !== undefined) {
    const lower = typeof sha === 'string' ? sha.toLowerCase() : '';
    if (!Sha256.is(lower)) return err(parseError(`${path}.hashes.sha256`, 'a sha256 digest', sha));
    sha256 = lower;
  }
  const requires = input['requires-python'];
  if (requires !== undefined && requires !== null && typeof requires !== 'string') return err(parseError(`${path}.requires-python`, 'text', requires));
  const yanked = input['yanked'];
  if (yanked !== undefined && typeof yanked !== 'boolean' && typeof yanked !== 'string') return err(parseError(`${path}.yanked`, 'a boolean or a reason', yanked));
  return ok({
    fileName: filename,
    url,
    sha256,
    requiresPython: typeof requires === 'string' && requires.trim() !== '' ? requires : undefined,
    yanked: yanked === true || typeof yanked === 'string',
  });
}

const projectPage: Codec<ProjectPage> = {
  shape: { kind: 'Unknown' },
  read: (input, path) => {
    if (!isBag(input)) return err(parseError(path, 'a structure', input));
    const meta = input['meta'];
    if (!isBag(meta) || typeof meta['api-version'] !== 'string') return err(parseError(`${path}.meta.api-version`, 'text', isBag(meta) ? meta['api-version'] : meta));
    // A newer major version may mean something else by the same fields.
    if (!/^1\.\d+$/.test(meta['api-version'])) return err(parseError(`${path}.meta.api-version`, 'version 1 of the API', meta['api-version']));
    const name = input['name'];
    if (typeof name !== 'string') return err(parseError(`${path}.name`, 'text', name));
    const files = input['files'];
    if (!Array.isArray(files)) return err(parseError(`${path}.files`, 'a list', files));
    const out: IndexFile[] = [];
    for (const [index, file] of files.entries()) {
      const parsed = readFile(file, `${path}.files[${index}]`);
      if (!parsed.ok) return parsed;
      out.push(parsed.value);
    }
    return ok({ name, files: out });
  },
  encode: () => {
    throw new Error('a project page is only read');
  },
};

export function parseProjectPage(text: string): Result<ProjectPage, ParseError> {
  return parseJson(projectPage, text);
}
