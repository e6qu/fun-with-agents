// The `install` tool (S10): Python packages are installed by the host, never
// by code inside the sandbox. The tool runs on the agent side; the wheels come
// through the egress proxy and are unpacked by the workspace realm.

import { WorkspacePath, describeDenial, err, mayRead, mayWrite, ok, programAccess, textPayload } from '@fwa/core';
import type { Option, PackageFileAccess, PackageSource, Result } from '@fwa/core';
import { boolean, fields, list, optional, string } from '@fwa/codec';
import { agentTool, describe } from '../registry/definition.ts';
import type { AgentTool, CallContext } from '../registry/definition.ts';

/** One wheel the tool dealt with, in the order the packages depend on each other. */
export interface PackageReport {
  readonly name: string;
  readonly version: string;
  readonly state: 'Installed' | 'AlreadyInstalled';
  readonly source: PackageSource;
  readonly fileName: string;
  readonly sha256: string;
}

export interface PackageRequest {
  readonly requirements: readonly string[];
  readonly editable: readonly { readonly directory: WorkspacePath; readonly extras: readonly string[] }[];
  readonly dependencies: boolean;
  readonly access: PackageFileAccess;
}

export interface InstallHost {
  /** Installs what is asked for, with what it depends on unless told not to, into the caller's layer. The error is a sentence for the model. */
  readonly installPackages: (request: PackageRequest, call: CallContext) => Promise<Result<readonly PackageReport[], string>>;
}

interface InstallInput {
  readonly packages: Option<readonly string[]>;
  readonly editable: Option<readonly string[]>;
  readonly no_deps: Option<boolean>;
}

/** `dir` or `dir[extra,...]`, as `pip install -e` takes it, resolved against the working directory. */
function editableOf(text: string, call: CallContext): Result<{ readonly directory: WorkspacePath; readonly extras: readonly string[] }, string> {
  const match = /^(.*?)(?:\[([^\]]*)\])?$/s.exec(text.trim());
  const path = match?.[1] ?? '';
  const extras = (match?.[2] ?? '')
    .split(',')
    .map((extra) => extra.trim().toLowerCase().replace(/[-_.]+/g, '-'))
    .filter((extra) => extra !== '');
  const resolved = WorkspacePath.resolve(call.parameters.workingDirectory, path === '' ? '.' : path);
  if (!resolved.ok) return err(`"${text.slice(0, 200)}" is not a path of the workspace: expected ${resolved.error.expected}`);
  return ok({ directory: resolved.value, extras });
}

function access(call: CallContext): PackageFileAccess {
  const denial = (checked: ReturnType<typeof mayRead>, verb: string, path: WorkspacePath): Result<true, string> =>
    checked.ok ? checked : err(`this role may not ${verb} ${path}: ${describeDenial(checked.error).replace(/^denied: /, '')}`);
  return {
    read: (path) => denial(mayRead(call.parameters, path), 'read', path),
    write: (path) => denial(mayWrite(call.parameters, path), 'write', path),
    protected: programAccess(call.parameters).protected,
  };
}

function line(report: PackageReport): string {
  const state = report.state === 'Installed' ? 'installed' : 'already installed';
  const source = report.source;
  switch (source.kind) {
    case 'Lock':
      return `${report.name} ${report.version}: ${state}`;
    case 'Index':
      return `${report.name} ${report.version}: ${state} from the package index (${report.fileName}, sha256 ${report.sha256})`;
    case 'Editable': {
      const where = source.paths.length === 0 ? '' : `, ${source.paths.join(' and ')} on sys.path`;
      const wrote = source.wrote.kind === 'Some' ? `; wrote its version file ${source.wrote.value}` : '';
      return `${report.name} ${report.version}: ${state} as editable from ${source.directory}${where}${wrote}`;
    }
  }
}

const install = agentTool<InstallInput, InstallHost>(
  describe(
    'install',
    'Mutating',
    [
      'Install Python packages for run_python, with what they depend on.',
      'A package built for this interpreter comes from its package list; any other comes from the package index, if one is configured, as a pure-Python wheel (a package with compiled code that the list does not have cannot be installed, and no source distribution is built).',
      'Give requirements as pip takes them, such as "numpy", "attrs>=23" or "requests[socks]".',
      'editable installs a checkout in the workspace the way pip install -e does, from its pyproject.toml: its source directory goes on sys.path, its metadata is installed, and where its build would write a version file from git, that file is written.',
      'An installed package is not replaced by another version. Code in the sandbox cannot install anything itself.',
    ].join(' '),
  ),
  fields<InstallInput>(
    { packages: optional(list(string)), editable: optional(list(string)), no_deps: optional(boolean) },
    {
      packages: 'Requirements, such as "numpy" or "pytest-mock>=3".',
      editable: 'Checkouts to install as editable, as directories with a pyproject.toml, absolute or relative to the working directory; "dir[test]" also installs the requirements of the extra "test".',
      no_deps: 'When true, install only what is named, not what it depends on.',
    },
  ),
  async (input, host, call) => {
    const requirements = input.packages.kind === 'Some' ? input.packages.value : [];
    const editableText = input.editable.kind === 'Some' ? input.editable.value : [];
    if (requirements.length === 0 && editableText.length === 0) return { kind: 'Failed', message: 'nothing to install: give packages, editable, or both' };
    const editable: { directory: WorkspacePath; extras: readonly string[] }[] = [];
    for (const text of editableText) {
      const parsed = editableOf(text, call);
      if (!parsed.ok) return { kind: 'Failed', message: parsed.error };
      editable.push(parsed.value);
    }
    const done = await host.installPackages({ requirements, editable, dependencies: input.no_deps.kind === 'Some' ? !input.no_deps.value : true, access: access(call) }, call);
    if (!done.ok) return { kind: 'Failed', message: done.error };
    return { kind: 'Succeeded', content: textPayload(done.value.map(line).join('\n')) };
  },
);

export const installTools: readonly AgentTool<InstallHost>[] = [install];
