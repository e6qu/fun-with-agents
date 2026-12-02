// The wasmtime host (design P5, 7.3): the build of its two components. What
// runs inside them is in `guest/`; the host that runs them is `host/host.py`.

export { ENTRIES, TOOLCHAIN, WIT, buildComponent, buildComponents } from './components/build.ts';
export type { Built, BuiltComponent } from './components/build.ts';
