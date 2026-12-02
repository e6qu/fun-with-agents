// Images the model is shown (PJ3, 30.3): given by the user with a message, or
// read from the workspace with `read_file`. The log records an image by its
// content hash; its bytes are stored once, beside the log, and attached to a
// request only by the adapter that sends it.

import type { Sha256 } from '../base/brand.ts';
import { err, none, ok, some } from '../base/result.ts';
import type { NonEmptyArray, Option, Result } from '../base/result.ts';

/** The image types both providers take. */
export type ImageMediaType = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';

export const IMAGE_MEDIA_TYPES: NonEmptyArray<ImageMediaType> = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

/** An image as the log holds it: what it is and which bytes, never the bytes. */
export interface ImageRef {
  readonly mediaType: ImageMediaType;
  readonly hash: Sha256;
  readonly size: number;
}

/** The limits on images, from configuration. */
export interface ImageLimits {
  /** The types accepted; others are refused, or read as binary files. */
  readonly mediaTypes: readonly ImageMediaType[];
  readonly maxBytes: number;
  /** How many images one user message may carry. */
  readonly maxPerMessage: number;
}

function startsWith(bytes: Uint8Array, prefix: readonly number[], at: number): boolean {
  if (bytes.length < at + prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) if (bytes[at + i] !== prefix[i]) return false;
  return true;
}

/**
 * What an image's bytes say it is, from its signature alone: a file name or a
 * declared type is not believed, since the provider checks the bytes.
 */
export function sniffImage(bytes: Uint8Array): Option<ImageMediaType> {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)) return some('image/png');
  if (startsWith(bytes, [0xff, 0xd8, 0xff], 0)) return some('image/jpeg');
  if (startsWith(bytes, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61], 0) || startsWith(bytes, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61], 0)) return some('image/gif');
  if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46], 0) && startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8)) return some('image/webp');
  return none;
}

export type ImageRefusal =
  | { readonly kind: 'NotAnImage' }
  | { readonly kind: 'TypeNotAccepted'; readonly mediaType: ImageMediaType }
  | { readonly kind: 'TooLarge'; readonly size: number; readonly limit: number };

/** Whether bytes are an image the limits accept, and of which type. */
export function checkImage(bytes: Uint8Array, limits: ImageLimits): Result<ImageMediaType, ImageRefusal> {
  const sniffed = sniffImage(bytes);
  if (sniffed.kind === 'None') return err({ kind: 'NotAnImage' });
  if (!limits.mediaTypes.includes(sniffed.value)) return err({ kind: 'TypeNotAccepted', mediaType: sniffed.value });
  if (bytes.length > limits.maxBytes) return err({ kind: 'TooLarge', size: bytes.length, limit: limits.maxBytes });
  return ok(sniffed.value);
}

export function describeImageRefusal(refusal: ImageRefusal): string {
  switch (refusal.kind) {
    case 'NotAnImage':
      return 'not a PNG, JPEG, GIF or WebP image';
    case 'TypeNotAccepted':
      return `${refusal.mediaType} images are not accepted by the configuration`;
    case 'TooLarge':
      return `the image is ${refusal.size} bytes; the limit is ${refusal.limit}`;
  }
}
