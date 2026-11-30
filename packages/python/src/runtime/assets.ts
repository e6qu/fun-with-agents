// The three files an interpreter is built from, checked against the pins
// (requirement S8). `PythonAssets` can be made only here, so whatever holds one
// holds bytes whose hashes matched; `runPython` accepts nothing else.
//
// The caller supplies the bytes. This package does not read files: on Node the
// caller reads them from the `pyodide` npm package, in the browser the agent
// fetches them and passes them to the workspace realm, and on Cloudflare they
// are bundled.

import { parseError } from '@fwa/codec';
import type { ParseError } from '@fwa/codec';
import { err, hashBytes, ok, utf8Decode } from '@fwa/core';
import type { Brand, Result, Sha256 } from '@fwa/core';
import { parsePyodideLock } from '../install/lock.ts';
import type { PyodideLock } from '../install/lock.ts';
import { PYODIDE_PINS } from './pins.ts';
import { wasm } from './wasm-api.ts';
import type { WasmModule } from './wasm-api.ts';

export interface PythonAssetBytes {
  /** `pyodide.asm.wasm` */
  readonly wasm: Uint8Array;
  /** `python_stdlib.zip` */
  readonly stdlib: Uint8Array;
  /** `pyodide-lock.json` */
  readonly lock: Uint8Array;
}

interface CheckedAssets {
  /** The interpreter, compiled once. Each run instantiates it afresh. */
  readonly module: WasmModule;
  readonly stdlib: Uint8Array;
  readonly lockText: string;
  readonly lock: PyodideLock;
}

export type PythonAssets = Brand<CheckedAssets, 'PythonAssets'>;

export type PythonAssetName = 'Wasm' | 'Stdlib' | 'Lock';

export type PythonAssetError =
  | { readonly kind: 'HashMismatch'; readonly asset: PythonAssetName; readonly expected: Sha256; readonly found: Sha256 }
  | { readonly kind: 'LockMalformed'; readonly error: ParseError }
  | { readonly kind: 'WasmRejected'; readonly detail: string };

interface Hashes {
  readonly wasm: Sha256;
  readonly stdlib: Sha256;
  readonly lock: Sha256;
}

function firstMismatch(found: Hashes): Result<true, PythonAssetError> {
  const pairs: readonly (readonly [PythonAssetName, Sha256, Sha256])[] = [
    ['Wasm', PYODIDE_PINS.wasm, found.wasm],
    ['Stdlib', PYODIDE_PINS.stdlib, found.stdlib],
    ['Lock', PYODIDE_PINS.lock, found.lock],
  ];
  for (const [asset, expected, hash] of pairs) {
    if (hash !== expected) return err({ kind: 'HashMismatch', asset, expected, found: hash });
  }
  return ok(true);
}

/** The brand's parser: the assets are `PythonAssets` exactly when their hashes are the pinned ones. */
function arePinned(assets: CheckedAssets, found: Hashes): assets is PythonAssets {
  return firstMismatch(found).ok;
}

/**
 * Checks the three files against the pinned hashes, parses the lock file and
 * compiles the interpreter. A mismatch is an error; nothing is compiled or
 * parsed from bytes that did not match.
 */
export async function loadPythonAssets(bytes: PythonAssetBytes): Promise<Result<PythonAssets, PythonAssetError>> {
  const found: Hashes = { wasm: hashBytes(bytes.wasm), stdlib: hashBytes(bytes.stdlib), lock: hashBytes(bytes.lock) };
  const matched = firstMismatch(found);
  if (!matched.ok) return matched;

  const lockText = utf8Decode(bytes.lock);
  if (lockText.kind === 'NotUtf8') {
    return err({
      kind: 'LockMalformed',
      error: parseError('$', 'UTF-8 text', `an invalid byte at offset ${lockText.offset}`),
    });
  }
  const lock = parsePyodideLock(lockText.text);
  if (!lock.ok) return err({ kind: 'LockMalformed', error: lock.error });

  let module: WasmModule;
  try {
    // A copy, so that the compiled module cannot be affected by the caller
    // changing its array while the compilation runs. (`new Uint8Array`, not
    // `slice`: on a Node Buffer `slice` is a view of the same memory.)
    module = await wasm.compile(new Uint8Array(bytes.wasm));
  } catch (cause) {
    return err({ kind: 'WasmRejected', detail: cause instanceof Error ? cause.message : 'compilation failed' });
  }

  // The standard library is copied for the same reason: every run reads it.
  const assets: CheckedAssets = { module, stdlib: new Uint8Array(bytes.stdlib), lockText: lockText.text, lock: lock.value };
  if (!arePinned(assets, found)) throw new Error('unreachable: the hashes were compared above');
  return ok(assets);
}
