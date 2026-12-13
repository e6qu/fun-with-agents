// An editable install of a checkout in the workspace, as `pip install -e`
// makes one: the project's name, version and dependencies are read from its
// `pyproject.toml`, and a small wheel is made that holds its metadata
// (`.dist-info`, so `importlib.metadata` finds the distribution) and a `.pth`
// file that puts the checkout's source directory on `sys.path`. Where the
// project's build backend would write a version file from version control
// (setuptools-scm, hatch-vcs), that file is made too. Pure: the shell reads
// the files and writes the results.

import { err, hashBytes, ok, utf8Encode } from '@fwa/core';
import type { Result } from '@fwa/core';
import { normalizePackageName } from './names.ts';
import { formatVersion, parseVersion } from './pep440.ts';
import { parseRequirement } from './pep508.ts';
import { parseToml, tomlAt, tomlString, tomlStrings } from './toml.ts';
import type { TomlTable } from './toml.ts';
import { writeStoredZip } from './zip-write.ts';

/** Where the project's version comes from. */
export type VersionSource =
  | { readonly kind: 'Static'; readonly version: string }
  /** Version control, as setuptools-scm, hatch-vcs and their kin derive it. */
  | { readonly kind: 'VersionControl'; readonly fallback: string | undefined; readonly localLabel: boolean }
  /**
   * A file of the checkout that assigns the version (`__version__ = "1.2"`),
   * or holds only the version: the first of `paths` (relative to the
   * checkout) that exists.
   */
  | { readonly kind: 'File'; readonly paths: readonly string[]; readonly form: 'Assignment' | 'Whole' };

export interface VersionFile {
  /** Relative to the checkout. */
  readonly path: string;
  /** A template with `{version}`, `{version_tuple}` and `{commit_id}`, or none for the backend's own. */
  readonly template: string | undefined;
}

export interface EditableProject {
  readonly name: string;
  readonly version: VersionSource;
  readonly versionFile: VersionFile | undefined;
  /** `project.dependencies`, as written. */
  readonly dependencies: readonly string[];
  /** `project.optional-dependencies`: each extra's requirements. */
  readonly extras: ReadonlyMap<string, readonly string[]>;
  readonly requiresPython: string | undefined;
  /** `entry_points.txt`, or none. */
  readonly entryPoints: string | undefined;
  /** Directories, relative to the checkout, that hold its import packages ("" for the checkout itself); undefined to look for `src`. */
  readonly roots: readonly string[] | undefined;
}

// A control character would end a line of the `.pth` file or of METADATA, and
// site runs a `.pth` line that starts with `import`: none is taken from the
// project's files or from a path.
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
// PEP 508's name, which METADATA's Name and an extra must be.
const NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;

function relative(path: string): Result<string, string> {
  if (CONTROL.test(path)) return err('a path in it has a control character, such as a line break');
  const trimmed = path.replace(/^\.\//, '').replace(/\/+$/, '');
  if (trimmed.startsWith('/') || trimmed.split('/').some((part) => part === '..')) return err(`${path} is not a path inside the checkout`);
  return ok(trimmed === '.' ? '' : trimmed);
}

function hatch(root: TomlTable, path: readonly string[]): string | undefined {
  return tomlString(root, ['tool', 'hatch', ...path]);
}

function versionControl(root: TomlTable): VersionSource | undefined {
  const scm = tomlAt(root, ['tool', 'setuptools_scm']);
  const hatchVcs = hatch(root, ['version', 'source']) === 'vcs';
  const pdm = tomlString(root, ['tool', 'pdm', 'version', 'source']) === 'scm';
  const gitVersioning = tomlAt(root, ['tool', 'setuptools-git-versioning']) !== undefined;
  if (scm === undefined && !hatchVcs && !pdm && !gitVersioning) return undefined;
  const fallback = tomlString(root, ['tool', 'setuptools_scm', 'fallback_version']) ?? hatch(root, ['version', 'raw-options', 'fallback_version']);
  const scheme = tomlString(root, ['tool', 'setuptools_scm', 'local_scheme']) ?? hatch(root, ['version', 'raw-options', 'local_scheme']);
  return { kind: 'VersionControl', fallback, localLabel: scheme !== 'no-local-version' };
}

function versionFileOf(root: TomlTable): VersionFile | undefined {
  const candidates: readonly (readonly [string | undefined, string | undefined])[] = [
    [tomlString(root, ['tool', 'setuptools_scm', 'version_file']), tomlString(root, ['tool', 'setuptools_scm', 'version_file_template'])],
    [tomlString(root, ['tool', 'setuptools_scm', 'write_to']), tomlString(root, ['tool', 'setuptools_scm', 'write_to_template'])],
    [hatch(root, ['build', 'hooks', 'vcs', 'version-file']), hatch(root, ['build', 'hooks', 'vcs', 'template'])],
    [hatch(root, ['build', 'targets', 'wheel', 'hooks', 'vcs', 'version-file']), hatch(root, ['build', 'targets', 'wheel', 'hooks', 'vcs', 'template'])],
    [tomlString(root, ['tool', 'pdm', 'version', 'write_to']), tomlString(root, ['tool', 'pdm', 'version', 'write_template'])],
  ];
  for (const [path, template] of candidates) if (path !== undefined) return { path, template };
  return undefined;
}

/** Where a module named with dots may be, under each of the roots the checkout might keep its packages in. */
function moduleFiles(dotted: string, roots: readonly string[] | undefined): readonly string[] {
  const path = dotted.replace(/\./g, '/');
  return (roots ?? ['', 'src']).flatMap((root) => {
    const prefix = root === '' ? '' : `${root}/`;
    return [`${prefix}${path}.py`, `${prefix}${path}/__init__.py`];
  });
}

function dynamicVersion(root: TomlTable, name: string, roots: readonly string[] | undefined): Result<VersionSource, string> {
  const vcs = versionControl(root);
  if (vcs !== undefined) return ok(vcs);
  const hatchPath = hatch(root, ['version', 'path']);
  if (hatchPath !== undefined) return ok({ kind: 'File', paths: [hatchPath], form: 'Assignment' });
  const attr = tomlString(root, ['tool', 'setuptools', 'dynamic', 'version', 'attr']);
  if (attr !== undefined) {
    const parts = attr.split('.');
    if (parts.length < 2) return err(`tool.setuptools.dynamic.version.attr "${attr}" names no module`);
    return ok({ kind: 'File', paths: moduleFiles(parts.slice(0, -1).join('.'), roots), form: 'Assignment' });
  }
  const fileKey = ['tool', 'setuptools', 'dynamic', 'version', 'file'];
  const single = tomlString(root, fileKey);
  const [file] = tomlStrings(root, fileKey) ?? (single === undefined ? [] : [single]);
  if (file !== undefined) return ok({ kind: 'File', paths: [file], form: 'Whole' });
  // flit takes the version from the module's `__version__`.
  if (tomlAt(root, ['tool', 'flit']) !== undefined || (tomlStrings(root, ['build-system', 'requires']) ?? []).some((requirement) => /^flit/.test(requirement))) {
    const module = tomlString(root, ['tool', 'flit', 'module', 'name']) ?? name.replace(/-/g, '_');
    return ok({ kind: 'File', paths: moduleFiles(module, roots), form: 'Assignment' });
  }
  return err('its version is dynamic, from a source this install does not know (it knows a static version, version control through setuptools-scm, hatch-vcs, pdm or setuptools-git-versioning, hatch\'s version path, setuptools\' attr and file, and flit)');
}

function rootsOf(root: TomlTable): Result<readonly string[] | undefined, string> {
  const hatchPackages = tomlStrings(root, ['tool', 'hatch', 'build', 'targets', 'wheel', 'packages']);
  const packageDir = tomlString(root, ['tool', 'setuptools', 'package-dir', '']);
  const where = tomlStrings(root, ['tool', 'setuptools', 'packages', 'find', 'where']);
  const listed = hatchPackages !== undefined ? hatchPackages.map((path) => path.split('/').slice(0, -1).join('/')) : packageDir !== undefined ? [packageDir] : where;
  if (listed === undefined) return ok(undefined);
  const out: string[] = [];
  for (const path of listed) {
    const made = relative(path);
    if (!made.ok) return made;
    if (!out.includes(made.value)) out.push(made.value);
  }
  return ok(out);
}

function entryPointsOf(root: TomlTable): Result<string | undefined, string> {
  const groups: [string, TomlTable][] = [];
  const scripts = tomlAt(root, ['project', 'scripts']);
  if (scripts?.kind === 'Table') groups.push(['console_scripts', scripts]);
  const gui = tomlAt(root, ['project', 'gui-scripts']);
  if (gui?.kind === 'Table') groups.push(['gui_scripts', gui]);
  const others = tomlAt(root, ['project', 'entry-points']);
  if (others?.kind === 'Table') for (const [group, entries] of others.entries) if (entries.kind === 'Table') groups.push([group, entries]);
  for (const [group, entries] of groups) {
    for (const [key, value] of entries.entries) {
      if ([group, key, value.kind === 'String' ? value.value : ''].some((text) => CONTROL.test(text))) return err(`the entry point ${key} of ${group} has a control character, such as a line break`);
    }
  }
  const sections = groups.map(([group, entries]) => [`[${group}]`, ...[...entries.entries].flatMap(([key, value]) => (value.kind === 'String' ? [`${key} = ${value.value}`] : []))].join('\n'));
  return ok(sections.length === 0 ? undefined : `${sections.join('\n\n')}\n`);
}

/** Reads what an editable install needs from the text of `pyproject.toml`. */
export function readEditableProject(pyproject: string): Result<EditableProject, string> {
  const parsed = parseToml(pyproject);
  if (!parsed.ok) return err(`pyproject.toml does not parse: ${parsed.error}`);
  const root = parsed.value;
  const name = tomlString(root, ['project', 'name']);
  if (name === undefined) return err('pyproject.toml has no [project] table with a name, so the distribution cannot be named');
  if (!NAME.test(name)) return err('project.name in pyproject.toml is not a name (PEP 508: letters, digits, ".", "_" and "-")');
  const roots = rootsOf(root);
  if (!roots.ok) return err(`${name}: ${roots.error}`);
  const dynamic = tomlStrings(root, ['project', 'dynamic']) ?? [];
  const staticVersion = tomlString(root, ['project', 'version']);
  let version: VersionSource;
  if (staticVersion !== undefined) version = { kind: 'Static', version: staticVersion };
  else if (dynamic.includes('version')) {
    const found = dynamicVersion(root, name, roots.value);
    if (!found.ok) return err(`${name}: ${found.error}`);
    version = found.value;
  } else return err(`${name}: pyproject.toml gives no version and does not mark it dynamic`);
  const dependencies = tomlStrings(root, ['project', 'dependencies']) ?? [];
  const extras = new Map<string, readonly string[]>();
  const optional = tomlAt(root, ['project', 'optional-dependencies']);
  if (optional?.kind === 'Table') {
    for (const [extra, value] of optional.entries) {
      const list = value.kind === 'Array' ? value.items.flatMap((item) => (item.kind === 'String' ? [item.value] : [])) : [];
      extras.set(extra, list);
    }
  }
  for (const extra of extras.keys()) if (!NAME.test(extra)) return err(`${name}: the extra "${extra}" is not a name (PEP 685)`);
  const requiresPython = tomlString(root, ['project', 'requires-python']);
  if (requiresPython !== undefined && CONTROL.test(requiresPython)) return err(`${name}: requires-python has a control character, such as a line break`);
  const entryPoints = entryPointsOf(root);
  if (!entryPoints.ok) return err(`${name}: ${entryPoints.error}`);
  const declared = version.kind === 'VersionControl' ? versionFileOf(root) : undefined;
  let versionFile: VersionFile | undefined;
  if (declared !== undefined) {
    const path = relative(declared.path);
    if (!path.ok) return err(`${name}: the version file ${path.error}`);
    versionFile = { path: path.value, template: declared.template };
  }
  if (version.kind === 'File') {
    for (const candidate of version.paths) {
      const path = relative(candidate);
      if (!path.ok) return err(`${name}: the version's file ${path.error}`);
    }
  }
  return ok({ name, version, versionFile, dependencies, extras, requiresPython, entryPoints: entryPoints.value, roots: roots.value });
}

/** The version a version-control backend gives a checkout: from its commit when known, or the configured fallback, or `0+unknown`. */
export function versionFromControl(source: Extract<VersionSource, { kind: 'VersionControl' }>, commit: string | undefined): string {
  // The checkout has one commit and no tags (git_fetch brings no history), which setuptools-scm writes this way.
  if (commit !== undefined) return source.localLabel ? `0.1.dev1+g${commit.slice(0, 7)}` : '0.1.dev1';
  return source.fallback ?? '0+unknown';
}

/** The version assigned in a module's text, as `__version__ = "1.2"` (or `VERSION`); for `Whole`, the trimmed text. */
export function versionInFile(text: string, form: 'Assignment' | 'Whole'): Result<string, string> {
  if (form === 'Whole') return text.trim() === '' ? err('the version file is empty') : ok(text.trim());
  const match = /^(?:__version__|VERSION)\s*(?::\s*\w+\s*)?=\s*['"]([^'"]+)['"]/m.exec(text);
  return match === null ? err('no __version__ = "..." assignment in it') : ok(match[1] ?? '');
}

function versionTuple(version: string): string {
  const parts = version.split(/[.+]/).map((part) => (/^\d+$/.test(part) ? part : `'${part}'`));
  return `(${parts.join(', ')}${parts.length === 1 ? ',' : ''})`;
}

/** The text of the version file a backend would write. */
export function versionFileText(file: VersionFile, version: string, commit: string | undefined): string {
  const commitId = commit === undefined ? 'None' : `'g${commit.slice(0, 7)}'`;
  if (file.template !== undefined) {
    return file.template
      .replace(/\{\{/g, '\u0000')
      .replace(/\}\}/g, '\u0001')
      .replace(/\{version\}/g, version)
      .replace(/\{version_tuple\}/g, versionTuple(version))
      .replace(/\{commit_id\}/g, commitId)
      .replace(/\u0000/g, '{')
      .replace(/\u0001/g, '}');
  }
  if (!file.path.endsWith('.py')) return `${version}\n`;
  return [
    '# file generated by the editable install of fun-with-agents, as setuptools-scm writes it',
    "# don't change, don't track in version control",
    '',
    '__all__ = ["__version__", "__version_tuple__", "version", "version_tuple", "__commit_id__", "commit_id"]',
    '',
    `__version__ = version = '${version}'`,
    `__version_tuple__ = version_tuple = ${versionTuple(version)}`,
    '',
    `__commit_id__ = commit_id = ${commitId}`,
    '',
  ].join('\n');
}

export interface EditableWheel {
  readonly fileName: string;
  readonly bytes: Uint8Array;
  /** The normalised version written into its metadata. */
  readonly version: string;
}

function base64Url(hex: string): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const bytes = (hex.match(/../g) ?? []).map((pair) => parseInt(pair, 16));
  let out = '';
  for (let at = 0; at < bytes.length; at += 3) {
    const [a = 0, b = 0, c = 0] = bytes.slice(at, at + 3);
    const chunk = (a << 16) | (b << 8) | c;
    const length = Math.min(3, bytes.length - at) + 1;
    for (let index = 0; index < length; index += 1) out += alphabet[(chunk >>> (18 - 6 * index)) & 63] ?? '';
  }
  return out;
}

/**
 * The wheel of an editable install: metadata and a `.pth` naming `paths`
 * (absolute paths of the interpreter, one per line). Each requirement is
 * checked to parse, so a broken one is refused here rather than when
 * something reads it.
 */
export function editableWheel(project: EditableProject, version: string, paths: readonly string[], checkout: string): Result<EditableWheel, string> {
  const parsedVersion = parseVersion(version);
  if (!parsedVersion.ok) return err(`${project.name}: the version "${version}" is not a version (PEP 440)`);
  const normal = formatVersion(parsedVersion.value);
  // Each path is a line of the `.pth`: one that is not absolute, or that
  // holds a line break, could start with `import`, which site runs.
  const unsafe = paths.find((path) => !path.startsWith('/') || CONTROL.test(path));
  if (unsafe !== undefined) return err(`${project.name}: the directory of its packages is not an absolute path on one line, so it cannot go in a .pth file`);
  if (CONTROL.test(checkout) || /["\\]/.test(checkout)) return err(`${project.name}: the checkout's path has a control character, a quote or a backslash, which direct_url.json cannot hold as written`);
  const distribution = normalizePackageName(project.name).replace(/-/g, '_');
  const lines = ['Metadata-Version: 2.1', `Name: ${project.name}`, `Version: ${normal}`];
  if (project.requiresPython !== undefined) lines.push(`Requires-Python: ${project.requiresPython}`);
  for (const requirement of project.dependencies) {
    const checked = parseRequirement(requirement);
    if (!checked.ok) return err(`${project.name}: a dependency does not parse: ${checked.error}`);
    if (CONTROL.test(requirement)) return err(`${project.name}: a dependency has a control character, such as a line break`);
    lines.push(`Requires-Dist: ${requirement}`);
  }
  for (const [extra, requirements] of project.extras) {
    lines.push(`Provides-Extra: ${extra}`);
    for (const requirement of requirements) {
      const checked = parseRequirement(requirement);
      if (!checked.ok) return err(`${project.name}: a dependency of the extra ${extra} does not parse: ${checked.error}`);
      if (CONTROL.test(requirement)) return err(`${project.name}: a dependency of the extra ${extra} has a control character, such as a line break`);
      const [body = '', ...marker] = requirement.split(';');
      const condition = marker.join(';').trim();
      lines.push(`Requires-Dist: ${body.trim()} ; ${condition === '' ? '' : `(${condition}) and `}extra == "${extra}"`);
    }
  }
  const info = `${distribution}-${normal}.dist-info`;
  const files: { name: string; text: string }[] = [
    { name: `__editable__.${distribution}-${normal}.pth`, text: `${paths.join('\n')}\n` },
    { name: `${info}/METADATA`, text: `${lines.join('\n')}\n` },
    { name: `${info}/INSTALLER`, text: 'fwa\n' },
    { name: `${info}/direct_url.json`, text: `{"dir_info": {"editable": true}, "url": "file://${checkout}"}\n` },
  ];
  if (project.entryPoints !== undefined) files.push({ name: `${info}/entry_points.txt`, text: project.entryPoints });
  const encoded = files.map((file) => ({ name: file.name, content: utf8Encode(file.text) }));
  const record = [...encoded.map((file) => `${file.name},sha256=${base64Url(hashBytes(file.content))},${file.content.length}`), `${info}/RECORD,,`].join('\n');
  encoded.push({ name: `${info}/RECORD`, content: utf8Encode(`${record}\n`) });
  // The build tag keeps it apart from the same version's wheel from an index.
  return ok({ fileName: `${distribution}-${normal}-0editable-py3-none-any.whl`, bytes: writeStoredZip(encoded), version: normal });
}
