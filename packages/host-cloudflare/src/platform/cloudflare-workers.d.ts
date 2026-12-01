// The platform modules the host's Worker modules import, declared by hand with
// only what is used (see `platform.ts`).

declare module 'cloudflare:workers' {
  export abstract class DurableObject<Env = unknown> {
    protected readonly ctx: import('./platform.ts').ObjectState;
    protected readonly env: Env;
    constructor(ctx: import('./platform.ts').ObjectState, env: Env);
  }
}
