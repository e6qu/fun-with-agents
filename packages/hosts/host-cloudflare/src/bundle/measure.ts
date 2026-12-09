// The sizes of the Cloudflare host as shipped (Node-side), for the budgets of
// 3.8 (`scripts/budgets.ts`). The host is built with its shipped agent entry,
// minified, and with the compiled Python packages it ships with, into a
// temporary directory that is removed afterwards. Compressed means gzip at its
// highest level, each module on its own, summed.

import { fileURLToPath } from 'node:url';
import { none } from '@fwa/core';
import { AGENT_FLAGS, SHIPPED_PYTHON_PACKAGES, buildHost } from './build.ts';
import type { WorkerModule } from './build.ts';
import { scratchDirectory } from './workerd.ts';

export interface CloudflareSizes {
  /** The agent's own script: the bundle of its entry, without the modules it was deployed with. */
  readonly agentScript: WorkerModule;
  /** Everything the workspace Worker is made of: its script and every binary (3.8: "workspace code on Cloudflare"). */
  readonly workspaceGzipped: number;
  readonly workspace: readonly WorkerModule[];
  /** What the build is made of, for `/self`: a module of the agent's Worker that is neither of the above. */
  readonly self: WorkerModule;
  /** The whole agent's Worker as uploaded: its script, the deployment module, `self` and the workspace. */
  readonly agentWorkerGzipped: number;
  readonly pythonPackages: readonly string[];
}

export async function measureCloudflareHost(wheels: string): Promise<CloudflareSizes> {
  const scratch = scratchDirectory('cloudflare-sizes');
  try {
    const built = await buildHost({
      out: scratch.path,
      agentEntry: fileURLToPath(new URL('../agent/agent-entry.ts', import.meta.url)),
      agentFlags: AGENT_FLAGS,
      pythonPackages: SHIPPED_PYTHON_PACKAGES,
      wheels,
      followQueue: 1000,
      commit: none,
      minify: true,
    });
    const find = (name: string): WorkerModule => {
      const module = built.agent.find((candidate) => candidate.name === name);
      if (module === undefined) throw new Error(`the build has no module ${name}`);
      return module;
    };
    const sum = (modules: readonly WorkerModule[]): number => modules.reduce((total, module) => total + module.gzipped, 0);
    return {
      agentScript: find('agent.js'),
      workspaceGzipped: sum(built.workspace),
      workspace: built.workspace,
      self: find('self.json'),
      agentWorkerGzipped: sum(built.agent),
      pythonPackages: built.pythonPackages.map((wheel) => `${wheel.name} ${wheel.version}`),
    };
  } finally {
    scratch.remove();
  }
}
