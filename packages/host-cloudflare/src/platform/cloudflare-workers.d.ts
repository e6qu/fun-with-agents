// The platform modules the host's Worker modules import, declared by hand with
// only what is used (see `platform.ts`), and the modules the build writes.

declare module 'cloudflare:workers' {
  export abstract class DurableObject<Env = unknown> {
    protected readonly ctx: import('./platform.ts').ObjectState;
    protected readonly env: Env;
    constructor(ctx: import('./platform.ts').ObjectState, env: Env);
  }
}

// The module the build writes into the workspace Worker: its compiled binaries (`workspace/workspace-modules.ts`).
declare module '*/fwa-workspace-modules.js' {
  export const modules: import('../workspace/workspace-modules.ts').WorkspaceModules;
}

// The module the build writes into the agent's Worker: what it was deployed with (`agent/deployment.ts`).
declare module '*/fwa-deployment.js' {
  export const deployment: import('../agent/deployment.ts').Deployment;
}
