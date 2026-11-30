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

/** A wheel's file name is one path segment and nothing else. */
export function isWheelFileName(name: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._+-]*\.whl$/.test(name) && !name.includes('..');
}
