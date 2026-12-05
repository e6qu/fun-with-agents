// Written by build/wasi/build.sh --update-pins. Do not edit by hand.

/** One WASI tool built by this project: the command name, the version of its source, and the SHA-256 of dist/<name>.wasm. */
export interface WasiToolPin {
  readonly name: string;
  readonly version: string;
  readonly sha256: string;
}

/** Every WASI tool in dist. The same values are in pins.json. */
export const wasiToolPins: readonly WasiToolPin[] = [
  { name: 'awk', version: '20251225', sha256: '30ac89d130c3f3c15c18b54f4fda9ba080c8e98d2e15a4952bac823e3b85be74' },
  { name: 'diff', version: '1', sha256: 'fe22b45f17a4f0ba30be2fc7ad80ffb6b73d99ffed1496fc0187e9b704983784' },
  { name: 'sqlite3', version: '3.54.1', sha256: '1d0890d1194dc395258047d5921b30bfe5c8c06a61605a9fb6c6ca16d5cc9d81' },
];
