// The `install` tool (S10): Python packages are installed by the host, never
// by code inside the sandbox. The tool runs on the agent side; the wheels come
// through the egress proxy and are unpacked by the workspace realm.

import { textPayload } from '@fwa/core';
import type { NonEmptyArray, Result } from '@fwa/core';
import { fields, nonEmptyList, string } from '@fwa/codec';
import { agentTool, describe } from '../registry/definition.ts';
import type { AgentTool, CallContext } from '../registry/definition.ts';

/** One wheel the tool dealt with, in the order the packages depend on each other. */
export interface PackageReport {
  readonly name: string;
  readonly version: string;
  readonly state: 'Installed' | 'AlreadyInstalled';
}

export interface InstallHost {
  /** Installs the named packages, with what they depend on, into the caller's layer. The error is a sentence for the model. */
  readonly installPackages: (names: readonly string[], call: CallContext) => Promise<Result<readonly PackageReport[], string>>;
}

interface InstallInput {
  readonly packages: NonEmptyArray<string>;
}

const install = agentTool<InstallInput, InstallHost>(
  describe(
    'install',
    'Mutating',
    'Install Python packages for run_python, with what they depend on. Only packages built for this interpreter can be installed; a name it does not know is an error. Code in the sandbox cannot install anything itself.',
  ),
  fields<InstallInput>({ packages: nonEmptyList(string) }, { packages: 'Package names, such as "numpy".' }),
  async (input, host, call) => {
    const done = await host.installPackages(input.packages, call);
    if (!done.ok) return { kind: 'Failed', message: done.error };
    const line = (report: PackageReport): string => `${report.name} ${report.version}: ${report.state === 'Installed' ? 'installed' : 'already installed'}`;
    return { kind: 'Succeeded', content: textPayload(done.value.map(line).join('\n')) };
  },
);

export const installTools: readonly AgentTool<InstallHost>[] = [install];
