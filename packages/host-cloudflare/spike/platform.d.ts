// The few platform declarations the spike Workers use, written by hand so the
// spikes need no types package.

declare module 'cloudflare:workers' {
  export abstract class DurableObject<Env = unknown> {
    protected readonly ctx: import('./platform-types.ts').ObjectState;
    protected readonly env: Env;
    constructor(ctx: import('./platform-types.ts').ObjectState, env: Env);
  }
}

declare module 'cloudflare:sockets' {
  export function connect(address: { readonly hostname: string; readonly port: number }): {
    readonly opened: Promise<unknown>;
    readonly close: () => Promise<void>;
  };
}

// A `.wasm` import is a module the platform compiled when the Worker was loaded.
declare module '*.wasm' {
  const module: unknown;
  export default module;
}
