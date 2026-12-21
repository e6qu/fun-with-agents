// Written by build/wasi/build.sh --update-pins. Do not edit by hand.

/** One WASI tool built by this project: the command name, the version of its source, and the SHA-256 of dist/<name>.wasm. */
export interface WasiToolPin {
  readonly name: string;
  readonly version: string;
  readonly sha256: string;
}

/** Every WASI tool in dist. The same values are in pins.json. */
export const wasiToolPins: readonly WasiToolPin[] = [
  { name: 'awk', version: '20251225', sha256: '1e119162333a0c9512d04dc66541848b6d883810047404dd2cd990c9e298b590' },
  { name: 'diff', version: '1', sha256: '676f088328f0c993df44f4ccdd4b8edcc7bce7ac9521709d556d35a5ee2a8ac5' },
  { name: 'sqlite3', version: '3.54.1', sha256: '9498ee2d88ce7b319ac0616e58d93ce89b25feda1b9d5fed784ffbb6a8570a7e' },
];
