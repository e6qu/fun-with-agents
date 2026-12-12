// The installers, npm's and Python's, as a script of their own, which the
// agent's Worker loads on a session's first install (3.8). A classic script
// declares every function of every module it bundles when it starts, whether
// or not the module is ever used, and the installers' were about 80 KiB of the
// Worker's heap.
//
// The agent's script and the installers' each have their own copy of a module
// both use, except for the classes an installer tests errors against: an error
// the agent's fetch throws is an instance of the agent's class, so the
// installers take those classes from the agent.

import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Plugin } from 'esbuild';
import { PATHS } from '../messages/messages.ts';

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../..');

/** Each export of the installers' script, and the module it comes from. */
const INSTALLERS: { readonly [name: string]: string } = {
  openWheelInstaller: resolve(repository, 'packages/agent/runtime/src/session/wheel-installer.ts'),
  runNpmInstall: resolve(repository, 'packages/agent/tools/src/npm/npm-install-run.ts'),
};

/** What the installers take from the agent's script, by module. */
const SHARED: { readonly [module: string]: readonly string[] } = {
  '@fwa/egress': ['EgressDeniedError', 'EgressTransportError'],
};

const INSTALLERS_GLOBAL = 'fwaInstallers';
const SHARED_GLOBAL = 'fwaShared';
const modules = new Set(Object.values(INSTALLERS));

/** The installers' script: its entry, and how it is built besides the agent's options. */
export const INSTALLERS_SCRIPT = {
  contents: Object.entries(INSTALLERS)
    .map(([name, module]) => `export { ${name} } from ${JSON.stringify(module)};`)
    .join('\n'),
  globalName: INSTALLERS_GLOBAL,
  plugin: {
    name: 'fwa-shared-with-the-agent',
    setup(build) {
      build.onResolve({ filter: /^@fwa\/[a-z-]+$/ }, (args) => (args.path in SHARED ? { path: args.path, namespace: 'fwa-shared' } : undefined));
      build.onLoad({ filter: /.*/, namespace: 'fwa-shared' }, (args) => ({
        contents: (SHARED[args.path] ?? []).map((name) => `export const ${name} = self.${SHARED_GLOBAL}[${JSON.stringify(args.path)}].${name};`).join('\n'),
        loader: 'js',
      }));
    },
  } satisfies Plugin,
} as const;

/**
 * For the agent's script: an `import()` of an installer becomes loading the
 * installers' script, from beside the agent's, once.
 */
export const installersOnDemand: Plugin = {
  name: 'fwa-installers-on-demand',
  setup(build) {
    build.onResolve({ filter: /\.ts$/ }, (args) =>
      args.kind === 'dynamic-import' && modules.has(resolve(args.resolveDir, args.path)) ? { path: 'installers', namespace: 'fwa-installers', pluginData: args.resolveDir } : undefined,
    );
    build.onLoad({ filter: /.*/, namespace: 'fwa-installers' }, (args) => {
      if (typeof args.pluginData !== 'string') throw new Error('an installer was loaded without the directory of the module importing it');
      const imports = Object.entries(SHARED).map(([module, names]) => `import { ${names.join(', ')} } from ${JSON.stringify(module)};`);
      const shared = Object.entries(SHARED).map(([module, names]) => `${JSON.stringify(module)}: { ${names.join(', ')} }`);
      return {
        contents: [
          ...imports,
          `self.${SHARED_GLOBAL} = { ${shared.join(', ')} };`,
          `importScripts(new URL(${JSON.stringify(PATHS.installers)}, self.location.href).href);`,
          `export const { ${Object.keys(INSTALLERS).join(', ')} } = self.${INSTALLERS_GLOBAL};`,
        ].join('\n'),
        loader: 'js',
        resolveDir: args.pluginData,
      };
    });
  },
};
