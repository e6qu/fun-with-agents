// @fwa/python: the Python executor (design 7.2). Pyodide, pinned by version and
// hash, run synchronously on the workspace thread against a `SyncFs`.

export { adoptCompiledPythonAssets, loadPythonAssets } from './runtime/assets.ts';
export type { BundledLibrary, CompiledPythonAssets, PythonAssetBytes, PythonAssetError, PythonAssetName, PythonAssets } from './runtime/assets.ts';

export { runPython, WORKSPACE_MOUNT } from './runtime/interpreter.ts';
export type {
  PythonEnd,
  PythonLimitName,
  PythonLimits,
  PythonRun,
  PythonRunOptions,
  PythonUsage,
} from './runtime/interpreter.ts';

export * from './install/install.ts';
export * from './install/resolve.ts';

export {
  createSyncFsBackend,
  errnoOf,
  mountSyncFs,
  parseEmscriptenFs,
  READ_PIECE_BYTES,
  sealInMemoryTree,
} from './runtime/syncfs-backend.ts';
export type { EmscriptenBackend, EmscriptenFs, HeapAccess } from './runtime/syncfs-backend.ts';
