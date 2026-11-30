// @fwa/python: the Python executor (design 7.2). Pyodide, pinned by version and
// hash, run synchronously on the workspace thread against a `SyncFs`.

export { loadPythonAssets } from './assets.ts';
export type { PythonAssetBytes, PythonAssetError, PythonAssetName, PythonAssets } from './assets.ts';

export { runPython, WORKSPACE_MOUNT } from './interpreter.ts';
export type {
  PythonEnd,
  PythonLimitName,
  PythonLimits,
  PythonRun,
  PythonRunOptions,
  PythonUsage,
} from './interpreter.ts';

export * from './install.ts';

export {
  createSyncFsBackend,
  errnoOf,
  mountSyncFs,
  parseEmscriptenFs,
  READ_PIECE_BYTES,
  sealInMemoryTree,
} from './syncfs-backend.ts';
export type { EmscriptenBackend, EmscriptenFs, HeapAccess } from './syncfs-backend.ts';
