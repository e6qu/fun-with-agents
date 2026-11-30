// The Pyodide release ships `pyodide.asm.mjs` without a declaration. Its
// default export is the function `loadPyodide` accepts as `createPyodideModule`.

declare module 'pyodide/pyodide.asm.mjs' {
  const createPyodideModule: NonNullable<import('pyodide').PyodideConfig['createPyodideModule']>;
  export default createPyodideModule;
}
