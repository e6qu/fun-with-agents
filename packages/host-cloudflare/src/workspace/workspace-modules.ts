// The shape of the module the build writes into the workspace Worker
// (`bundle/build.ts`): the binaries the platform compiled or loaded when the
// Worker was loaded. The realm compiles nothing at run time, which the
// platform does not allow (V10).

import type { BundledLibrary } from '@fwa/python';

export interface WorkspaceModules {
  readonly quickjs: unknown;
  /** `pyodide.asm.wasm`, compiled at load. */
  readonly interpreter: unknown;
  /** The hash the build found for the interpreter's bytes, which it checked against the pin. */
  readonly interpreterSha256: string;
  /** `python_stdlib.zip`, as bytes. */
  readonly stdlib: unknown;
  /** `pyodide-lock.json`, as bytes. */
  readonly lock: unknown;
  /** The type remover's WebAssembly, compiled at load. */
  readonly amaro: unknown;
  /** The compiled libraries of the Python packages built into this deployment. */
  readonly libraries: readonly (Omit<BundledLibrary, 'module'> & { readonly module: unknown })[];
}
