// The type remover of programs (section 10) in the workspace Worker: `amaro`,
// the one Node has built in and the browser realm uses, at the pinned version.
//
// It carries its WebAssembly as base64 and compiles it when it is first
// loaded, which this platform does not allow (V10). The build takes the bytes
// out (`bundle/amaro.ts`) and makes them a module the platform compiles at
// load, and changes the one line that compiled them to read this global. This
// module is imported before `amaro`, so the global is set when amaro's module
// is evaluated.

import { modules } from './fwa-workspace-modules.js';

/** The name of the global the build's change to amaro reads. Kept in step with `bundle/amaro.ts`. */
export const AMARO_MODULE_GLOBAL = '__fwaAmaroModule';

Reflect.set(globalThis, AMARO_MODULE_GLOBAL, modules.amaro);
