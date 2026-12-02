// What both sides of the workspace channel need to agree on about an
// installed wheel (S10): how the result is reported and where the record that
// a wheel is installed lives.

/** What the workspace answers when asked to unpack a wheel into a layer. */
export type WheelUnpackReply =
  | { readonly kind: 'Installed'; readonly files: number; readonly bytes: number }
  | { readonly kind: 'AlreadyInstalled' }
  /** Nothing of the wheel is left behind. */
  | { readonly kind: 'InstallFailed'; readonly detail: string };

/**
 * Inside `site-packages`: one empty file per installed wheel, named after the
 * wheel and written after its last file. A wheel is installed when its record
 * is there.
 */
export const WHEEL_MARKER_DIRECTORY = '.installed-wheels';

/**
 * Inside `site-packages`: where the wheels that are shared libraries for other
 * packages (`WheelTarget` `DynamicLibraries`) are unpacked. The interpreter
 * shows this directory where Pyodide's dynamic linker looks for a library by
 * name (`PYODIDE_PINS.sharedLibraries`). It is inside `site-packages` so that
 * it is in every layer a package is, and readable by every program, as
 * installed packages are.
 */
export const SHARED_LIBRARY_DIRECTORY = '.shared-libraries';

/**
 * A wheel's file name is one path segment and nothing else. The release ships
 * packages as `.whl` and shared libraries as `.zip`; both are zip archives.
 */
export function isWheelFileName(name: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._+-]*\.(whl|zip)$/.test(name) && !name.includes('..');
}
