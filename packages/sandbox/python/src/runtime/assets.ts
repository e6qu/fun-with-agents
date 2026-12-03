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
import { Sha256, err, hashBytes, ok, toHex, utf8Decode } from '@fwa/core';
import type { Brand, Result } from '@fwa/core';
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

/**
 * A compiled library of a package that is built into the host (7.2: on
 * Cloudflare, compiled packages are declared at build time). It is loaded
 * from its module, not from the file the package's wheel put in
 * `site-packages`, and only for a layer where that wheel is installed.
 */
export interface BundledLibrary {
  /** The wheel it came from, as the lock file names it. */
  readonly wheel: string;
  /** Where the wheel puts it, inside `site-packages`. */
  readonly path: string;
  readonly module: WasmModule;
}

interface CheckedAssets {
  /** The interpreter, compiled once. Each run instantiates it afresh. */
  readonly module: WasmModule;
  readonly stdlib: Uint8Array;
  readonly lockText: string;
  readonly lock: PyodideLock;
  /** None on a host that loads compiled packages from their files. */
  readonly libraries: readonly BundledLibrary[];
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
 * SHA-256 by the platform's Web Crypto, which every host that loads the
 * interpreter from bytes has (Node, Deno, a browser's Worker on its secure
 * origin). The interpreter and its library are about twelve megabytes, which
 * the core's own hash takes a tenth of a second over, and the realm is not
 * ready until they are checked (3.8).
 *
 * A browser gives Web Crypto's digest only to a secure context, and the realm
 * of a static host runs from a blob in an opaque origin, which is not one
 * (`browser.sandboxOrigin` "null"). There the core's hash is used: the same
 * digest, a little slower.
 */
async function platformSha256(bytes: Uint8Array<ArrayBuffer>): Promise<Sha256> {
  if (globalThis.crypto.subtle === undefined) return hashBytes(bytes);
  const hex = toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
  if (!Sha256.is(hex)) throw new Error('the platform gave a SHA-256 digest that is not 32 bytes');
  return hex;
}

/**
 * Checks the three files against the pinned hashes, parses the lock file and
 * compiles the interpreter. A mismatch is an error; nothing is compiled or
 * parsed from bytes that did not match.
 */
export async function loadPythonAssets(bytes: PythonAssetBytes): Promise<Result<PythonAssets, PythonAssetError>> {
  // Copies, hashed and then used, so that the caller changing its arrays
  // after the check (the compilation below waits) cannot change what runs.
  // (`new Uint8Array`, not `slice`: on a Node Buffer `slice` is a view of the
  // same memory.)
  const wasmBytes = new Uint8Array(bytes.wasm);
  const stdlib = new Uint8Array(bytes.stdlib);
  const lockBytes = new Uint8Array(bytes.lock);
  const [wasmHash, stdlibHash, lockHash] = await Promise.all([platformSha256(wasmBytes), platformSha256(stdlib), platformSha256(lockBytes)]);
  const found: Hashes = { wasm: wasmHash, stdlib: stdlibHash, lock: lockHash };
  const matched = firstMismatch(found);
  if (!matched.ok) return matched;

  const lockText = utf8Decode(lockBytes);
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
    module = await wasm.compile(wasmBytes);
  } catch (cause) {
    return err({ kind: 'WasmRejected', detail: cause instanceof Error ? cause.message : 'compilation failed' });
  }

  const assets: CheckedAssets = { module, stdlib, lockText: lockText.text, lock: lock.value, libraries: [] };
  if (!arePinned(assets, found)) throw new Error('unreachable: the hashes were compared above');
  return ok(assets);
}

/** The interpreter as a host that cannot compile WebAssembly at run time has it (Cloudflare, V10). */
export interface CompiledPythonAssets {
  /**
   * `pyodide.asm.wasm`, compiled by the platform when the Worker was loaded.
   * There are no bytes here to hash: the build checked them against the pin
   * before it made them a module of the Worker, and the deployment is what
   * holds the check.
   */
  readonly module: WasmModule;
  /** The hash the build found for the interpreter's bytes. It must be the pinned one. */
  readonly wasmSha256: Sha256;
  readonly stdlib: Uint8Array;
  readonly lock: Uint8Array;
  readonly libraries: readonly BundledLibrary[];
}

/**
 * The second way to `PythonAssets`, for a host whose platform compiled the
 * interpreter and the packages' libraries at load. The standard library and
 * the lock file are checked here as `loadPythonAssets` checks them.
 */
export function adoptCompiledPythonAssets(compiled: CompiledPythonAssets): Result<PythonAssets, PythonAssetError> {
  // A copy of the standard library, hashed and then kept, as in `loadPythonAssets`.
  const stdlib = new Uint8Array(compiled.stdlib);
  const found: Hashes = { wasm: compiled.wasmSha256, stdlib: hashBytes(stdlib), lock: hashBytes(compiled.lock) };
  const matched = firstMismatch(found);
  if (!matched.ok) return matched;
  const lockText = utf8Decode(compiled.lock);
  if (lockText.kind === 'NotUtf8') return err({ kind: 'LockMalformed', error: parseError('$', 'UTF-8 text', `an invalid byte at offset ${lockText.offset}`) });
  const lock = parsePyodideLock(lockText.text);
  if (!lock.ok) return err({ kind: 'LockMalformed', error: lock.error });
  const assets: CheckedAssets = { module: compiled.module, stdlib, lockText: lockText.text, lock: lock.value, libraries: compiled.libraries };
  if (!arePinned(assets, found)) throw new Error('unreachable: the hashes were compared above');
  return ok(assets);
}
