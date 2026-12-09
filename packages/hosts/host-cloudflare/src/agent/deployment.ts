// What the agent's Worker was deployed with: the module the build writes
// (`bundle/build.ts`) has this shape. Everything in it is fixed at deploy
// time: the workspace Worker the agent object loads as its facet, the
// binaries, what the build is made of, and the compiled Python packages built
// in (7.2, owner's decision of 2026-12-01).

import type { BundledWheel } from '@fwa/runtime';

export interface WorkspaceWorker {
  /** Names the code, so that the loader never serves the code of another build under it. */
  readonly id: string;
  readonly compatibilityDate: string;
  readonly compatibilityFlags: readonly string[];
  readonly mainModule: string;
  /** As the loader takes them: text for an ES module, `{ data }` for bytes, a compiled module as it is. */
  readonly modules: { readonly [name: string]: unknown };
}

export interface Deployment {
  readonly workspace: WorkspaceWorker;
  /** QuickJS, compiled at load, for the hook runner. The workspace has its own. */
  readonly quickjs: unknown;
  /** The interpreter's lock file, as bytes: the one the workspace loads. */
  readonly pyodideLock: unknown;
  /** What the build is made of, as the browser host's `selfBundle` encodes it (section 16). */
  readonly self: string;
  readonly pythonPackages: readonly BundledWheel[];
  /** How many frames may wait for one follower of a conversation before it is ended (A4). */
  readonly followQueue: number;
  /**
   * The web client's page, which the Worker sends at each session's address
   * (21.4), and its content security policy. The files it loads are the
   * deployment's static assets.
   */
  readonly page: { readonly html: string; readonly contentSecurityPolicy: string };
}
