// What `install` reads of a Python package: a wheel, which is a zip archive,
// and what the wheel and the package index say of it (its file name, its
// METADATA, requirements, versions and specifiers), and a project's
// `pyproject.toml`.

import { ok } from '../../../packages/agent/core/src/index.ts';
import type { Result } from '../../../packages/agent/core/src/index.ts';
import { extractZipEntry, readZipDirectory } from '../../../packages/sandbox/python/src/install/zip.ts';
import type { ZipEntry } from '../../../packages/sandbox/python/src/install/zip.ts';
import { wheelPaths } from '../../../packages/sandbox/python/src/install/wheel.ts';
import { parseCoreMetadata, parseWheelName } from '../../../packages/sandbox/python/src/install/pure/distribution.ts';
import { compareVersions, formatSpecifierSet, formatVersion, parseSpecifierSet, parseVersion } from '../../../packages/sandbox/python/src/install/pure/pep440.ts';
import type { Version } from '../../../packages/sandbox/python/src/install/pure/pep440.ts';
import { applies, evaluateMarker, parseMarker, parseRequirement } from '../../../packages/sandbox/python/src/install/pure/pep508.ts';
import type { MarkerEnvironment } from '../../../packages/sandbox/python/src/install/pure/pep508.ts';
import { parseProjectPage } from '../../../packages/sandbox/python/src/install/pure/simple-index.ts';
import { parseToml } from '../../../packages/sandbox/python/src/install/pure/toml.ts';
import { buildZip } from '../../../packages/sandbox/python/test/support/zip-builder.ts';
import type { ZipInput } from '../../../packages/sandbox/python/test/support/zip-builder.ts';
import { bytesInput, holds, same, textInput } from '../harness.ts';
import type { Target } from '../harness.ts';
import { mutateBytes, mutateJson, mutateText, nestText, randomText } from '../mutate.ts';
import type { Random } from '../random.ts';

const encoder = new TextEncoder();

// --- the zip reader -----------------------------------------------------------------------

const NAME_PIECES = ['pkg', 'pkg/', '/', '..', '.', 'a.py', '__init__.py', 'pkg-1.0.dist-info/', 'METADATA', 'RECORD', '\\', 'é', ' ', ''];

function entryName(random: Random): string {
  let name = '';
  for (let i = random.size(1, 5); i > 0; i--) name += random.pick(NAME_PIECES);
  return name === '' ? 'a' : name;
}

function entryContent(random: Random): Uint8Array {
  return random.weighted<() => Uint8Array>([
    [6, () => encoder.encode(randomText(random, random.size(0, 300)))],
    [1, () => new Uint8Array(random.between(100_000, 4_000_000))],
    [1, () => random.bytes(random.size(0, 2000))],
  ])();
}

function archive(random: Random): ZipInput[] {
  return Array.from({ length: random.size(1, 12) }, () => {
    const name = entryName(random);
    const mode = random.weighted<() => number | undefined>([[4, () => 0o644], [1, () => 0o755], [1, () => undefined], [1, () => random.below(0o10000)]])();
    return { name, content: name.endsWith('/') ? new Uint8Array(0) : entryContent(random), method: random.chance(0.6) ? 'Deflated' : 'Stored', ...(mode === undefined ? {} : { mode }) };
  });
}

/** Mutations aimed at the fields of the records: a size, an offset, a count, a method or a length. */
function mutateZip(random: Random, bytes: Uint8Array): Uint8Array {
  const out = bytes.slice();
  for (let i = random.size(1, 4); i > 0; i--) {
    const at = random.below(Math.max(1, out.length));
    const value = random.pick([0, 1, 0xff, 0x7f, 0x80, random.below(256)]);
    out[at] = value;
    if (random.chance(0.3) && at + 1 < out.length) out[at + 1] = random.pick([0, 0xff, random.below(256)]);
  }
  return out;
}

interface Extracted {
  readonly name: string;
  readonly outcome: Result<true, unknown>;
  readonly content: Uint8Array;
}

async function extractAll(bytes: Uint8Array, entries: readonly ZipEntry[]): Promise<Extracted[]> {
  const out: Extracted[] = [];
  for (const entry of entries) {
    const pieces: Uint8Array[] = [];
    let size = 0;
    const outcome = await extractZipEntry(bytes, entry, (piece) => {
      pieces.push(piece.slice());
      size += piece.length;
      return ok(true);
    });
    holds(size <= entry.size, () => `${entry.name}: ${size} bytes handed out, where the directory says ${entry.size}`);
    const content = new Uint8Array(size);
    let at = 0;
    for (const piece of pieces) {
      content.set(piece, at);
      at += piece.length;
    }
    out.push({ name: entry.name, outcome, content });
  }
  return out;
}

/**
 * Any bytes are read to a directory or a `ZipError`, and each entry to its
 * content or a `ZipError`, never more of it than the directory says. An
 * archive as written is read back to the same names and contents. Every path
 * a wheel's unpacking would make is inside its target.
 */
const zip: Target = {
  name: 'python.zip',
  about: "the zip reader that unpacks a wheel, and the paths a wheel's entries name",
  generate: (random) => {
    const inputs = archive(random);
    const bytes = buildZip(inputs);
    if (random.chance(0.4)) return bytes;
    return random.chance(0.7) ? mutateZip(random, bytes) : mutateBytes(random, bytes);
  },
  check: async (input) => {
    const bytes = bytesInput(input);
    const directory = readZipDirectory(bytes);
    const paths = wheelPaths(bytes);
    holds(directory.ok === paths.ok, () => 'the zip reader and the wheel reader disagree on whether this is an archive');
    if (paths.ok) {
      for (const path of [...paths.value.files, ...paths.value.directories]) {
        const [root, ...segments] = path.split('/');
        holds(root === '' && segments.length > 0 && !segments.some((segment) => segment === '..' || segment === '.' || segment === ''), () => `a wheel would make the path ${JSON.stringify(path)}`);
      }
    }
    if (!directory.ok) return;
    await extractAll(bytes, directory.value);
  },
};

/** An archive written by the test's zip builder is read back as it was written. */
const zipRoundTrip: Target = {
  name: 'python.zip-round-trip',
  about: 'zip archives as written, read back to the same names and contents',
  generate: (random) => JSON.stringify(Array.from({ length: random.size(1, 8) }, () => ({ name: entryName(random), text: randomText(random, random.size(0, 3000)), deflated: random.chance(0.6), mode: random.chance(0.8) ? 0o644 : null }))),
  check: async (input) => {
    const raw: unknown = JSON.parse(textInput(input));
    if (!Array.isArray(raw)) return;
    const inputs: ZipInput[] = raw.map((one: { name: string; text: string; deflated: boolean; mode: number | null }) => ({ name: one.name, content: encoder.encode(one.text), method: one.deflated ? 'Deflated' : 'Stored', ...(one.mode === null ? {} : { mode: one.mode }) }));
    const bytes = buildZip(inputs);
    const directory = readZipDirectory(bytes);
    holds(directory.ok, () => `an archive as written is not read: ${JSON.stringify(directory)}`);
    if (!directory.ok) return;
    holds(same(directory.value.map((entry) => entry.name), inputs.map((one) => one.name)), () => 'the names read are not the names written');
    const extracted = await extractAll(bytes, directory.value);
    for (const [index, one] of extracted.entries()) {
      holds(one.outcome.ok, () => `${one.name} as written is not extracted: ${JSON.stringify(one.outcome)}`);
      holds(same(one.content, inputs[index]?.content), () => `${one.name} is read back as other content`);
    }
  },
};

// --- what a wheel and an index say ----------------------------------------------------------

const ENVIRONMENT: MarkerEnvironment = {
  python_version: '3.13',
  python_full_version: '3.13.2',
  os_name: 'posix',
  sys_platform: 'emscripten',
  platform_release: '4.0.9',
  platform_system: 'Emscripten',
  platform_version: '#1',
  platform_machine: 'wasm32',
  platform_python_implementation: 'CPython',
  implementation_name: 'cpython',
  implementation_version: '3.13.2',
};

const VERSION_PIECES = ['1', '0', '2024', '.', '!', 'a', 'b', 'rc', 'c', 'alpha', 'pre', 'post', 'rev', 'r', 'dev', '-', '_', '+', 'local', 'v', '9'.repeat(17), '9'.repeat(400), ' ', '*', '.*'];
const SPECIFIER_PIECES = ['==', '!=', '<=', '>=', '<', '>', '~=', '===', ',', ' ', '.*', '1.0', '2', '1.0a1', '1!2', '1.0+local', '1.0.post1', '1.0.dev0'];
const MARKER_PIECES = ['python_version', 'extra', 'os_name', 'sys_platform', 'platform_machine', 'implementation_name', "'3.8'", '"3.13"', "'wasm32'", "'test'", '==', '!=', '<', '>=', '~=', '===', 'in', 'not in', 'and', 'or', '(', ')', ' ', ';'];
const METADATA_LINES = ['Metadata-Version: 2.1', 'Name: pkg', 'Version: 1.0', 'Requires-Dist: other (>=1.0)', "Requires-Dist: extra-thing; extra == 'test'", 'Summary: s', '  continued', '\tcontinued', '', 'Name: again', 'no colon', ': no name', 'Version:'];
const TOML_PIECES = ['[project]', '[[a.b]]', 'name = "pkg"', 'version = "1.0"', "dynamic = ['version']", 'a.b.c = 1', 'x = [1, [2, [3]]]', 'y = { z = 1 }', '"""', "'''", '\\u00e9', '=', '[', ']', '{', '}', ',', '\n', ' ', '#', '1979-05-27T07:32:00Z', '0x1F', 'inf', 'nan', '+1_000', '1e400', '9'.repeat(30)];

function pieces(random: Random, from: readonly string[], count: number): string {
  let out = '';
  for (let i = count; i > 0; i--) out += random.pick(from);
  return out;
}

type Kind = 'version' | 'specifiers' | 'requirement' | 'marker' | 'metadata' | 'wheel-name' | 'toml' | 'index';
const KINDS: readonly Kind[] = ['version', 'specifiers', 'requirement', 'marker', 'metadata', 'wheel-name', 'toml', 'index'];

function textOf(random: Random, kind: Kind): string {
  switch (kind) {
    case 'version':
      return random.chance(0.7) ? pieces(random, VERSION_PIECES, random.size(1, 10)) : randomText(random, random.size(1, 20));
    case 'specifiers':
      return pieces(random, SPECIFIER_PIECES, random.size(1, 12));
    case 'requirement':
      return `${random.pick(['pkg', 'a.b-c', 'Pkg_Name', '-x', ''])}${random.chance(0.3) ? `[${pieces(random, ['test', ',', ' ', 'a b', ''], 3)}]` : ''}${pieces(random, SPECIFIER_PIECES, random.size(0, 4))}${random.chance(0.5) ? `; ${pieces(random, MARKER_PIECES, random.size(1, 12))}` : ''}`;
    case 'marker':
      return random.weighted<() => string>([
        [6, () => pieces(random, MARKER_PIECES, random.size(1, 16))],
        [1, () => `${'('.repeat(random.between(1000, 50_000))}python_version > '3'${')'.repeat(random.between(1000, 50_000))}`],
        [1, () => Array.from({ length: random.between(1000, 50_000) }, () => "os_name == 'posix'").join(random.pick([' and ', ' or ']))],
      ])();
    case 'metadata':
      return Array.from({ length: random.size(1, 14) }, () => random.pick(METADATA_LINES)).join(random.pick(['\n', '\r\n', '\r']));
    case 'wheel-name':
      return `${pieces(random, ['pkg', '-', '1.0', '_', 'py3', 'none', 'any', '.', 'cp313', '1', 'é'], random.size(3, 14))}${random.chance(0.8) ? '.whl' : ''}`;
    case 'toml':
      return random.weighted<() => string>([
        [6, () => pieces(random, TOML_PIECES, random.size(1, 30))],
        [1, () => `x = ${'['.repeat(random.between(1000, 50_000))}1${']'.repeat(random.between(1000, 50_000))}`],
        [1, () => `x = ${'{ a = '.repeat(random.between(1000, 50_000))}1${' }'.repeat(random.between(1000, 50_000))}`],
        [1, () => `${Array.from({ length: random.between(1000, 30_000) }, (_, i) => `[t${i}]\nk = 1`).join('\n')}`],
        [1, () => `a${'.a'.repeat(random.between(1000, 30_000))} = 1`],
      ])();
    case 'index': {
      const page = { meta: { 'api-version': '1.1' }, name: 'pkg', files: [{ filename: 'pkg-1.0-py3-none-any.whl', url: 'pkg-1.0-py3-none-any.whl', hashes: { sha256: 'a'.repeat(64) }, 'requires-python': '>=3.8', yanked: false }] };
      return random.weighted<() => string>([
        [3, () => JSON.stringify(mutateJson(random, page, ['meta', 'api-version', 'files', 'filename', 'url', 'hashes', 'sha256', 'requires-python', 'yanked', '2.0'])) ?? 'null'],
        [1, () => nestText(random, JSON.stringify(page), random.between(1000, 50_000), 'files')],
      ])();
    }
  }
}

function sameVersion(a: Version, b: Version): boolean {
  return same({ ...a, text: '' }, { ...b, text: '' });
}

/**
 * Any text is read to its value or a reason, never a throw. A version read
 * holds whole numbers that can be counted, and its normal form reads back to
 * the same version; a specifier set's normal form reads back to the same
 * normal form; a marker read is evaluated to a truth or a reason.
 */
const metadata: Target = {
  name: 'python.metadata',
  about: 'versions, specifiers, requirements, markers, METADATA, wheel names, pyproject.toml and index pages',
  generate: (random) => {
    const kind = random.pick(KINDS);
    const text = textOf(random, kind);
    return `${kind}\n${random.chance(0.15) ? mutateText(random, text) : text}`;
  },
  check: (input) => {
    const text = textInput(input);
    const newline = text.indexOf('\n');
    const kind = KINDS.find((one) => one === text.slice(0, newline));
    if (newline < 0 || kind === undefined) return;
    const body = text.slice(newline + 1);
    switch (kind) {
      case 'version': {
        const version = parseVersion(body);
        if (!version.ok) return;
        const numbers = [version.value.epoch, ...version.value.release, version.value.pre?.number ?? 0, version.value.post ?? 0, version.value.dev ?? 0, ...version.value.local.filter((part) => typeof part === 'number')];
        holds(numbers.every((number) => Number.isSafeInteger(number)), () => `${JSON.stringify(body)} read to numbers that cannot be counted: ${JSON.stringify(numbers)}`);
        const normal = formatVersion(version.value);
        const again = parseVersion(normal);
        holds(again.ok && sameVersion(again.value, version.value) && compareVersions(again.value, version.value) === 0, () => `${JSON.stringify(body)} normalised to ${normal}, which reads as ${JSON.stringify(again)}`);
        return;
      }
      case 'specifiers': {
        const set = parseSpecifierSet(body);
        if (!set.ok) return;
        const normal = formatSpecifierSet(set.value);
        const again = parseSpecifierSet(normal);
        holds(again.ok && formatSpecifierSet(again.value) === normal, () => `${JSON.stringify(body)} normalised to ${normal}, which reads as ${JSON.stringify(again)}`);
        return;
      }
      case 'requirement': {
        const requirement = parseRequirement(body);
        if (requirement.ok) applies(requirement.value, ENVIRONMENT, ['test']);
        return;
      }
      case 'marker': {
        const marker = parseMarker(body);
        if (marker.ok) evaluateMarker(marker.value, ENVIRONMENT, 'test');
        return;
      }
      case 'metadata': {
        const read = parseCoreMetadata(body);
        if (read.ok) for (const line of read.value.requiresDist) parseRequirement(line);
        return;
      }
      case 'wheel-name':
        parseWheelName(body);
        return;
      case 'toml':
        parseToml(body);
        return;
      case 'index':
        parseProjectPage(body);
        return;
    }
  },
};

export const pythonTargets: readonly Target[] = [zip, zipRoundTrip, metadata];
