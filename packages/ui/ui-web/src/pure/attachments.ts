// Images attached to a message in the composer (PJ3, 21.4), as pure
// functions: which files are taken, and the reason each other one is refused,
// said in words the page shows. The session checks every image again when the
// message arrives; this is so that the user hears why before sending.

import { checkImage, describeImageRefusal, err, ok } from '@fwa/core';
import type { ImageLimits, ImageMediaType, Result } from '@fwa/core';
import { describeSize } from './files.ts';

/** An image waiting in the composer to go with the next message. */
export interface Attachment {
  /** Unique within the page, so that removing one removes that one. */
  readonly id: number;
  readonly name: string;
  readonly mediaType: ImageMediaType;
  readonly bytes: Uint8Array;
}

const TYPE_NAMES: { readonly [type in ImageMediaType]: string } = {
  'image/png': 'PNG',
  'image/jpeg': 'JPEG',
  'image/gif': 'GIF',
  'image/webp': 'WebP',
};

/** The types a file picker offers, as its `accept` attribute. */
export function acceptedTypes(limits: ImageLimits): string {
  return limits.mediaTypes.join(',');
}

/** The limits, short, for the Attach tooltip: "up to 8, 4.8 MB each". */
export function describeImageLimits(limits: ImageLimits): string {
  return `up to ${limits.maxPerMessage}, ${describeSize(limits.maxBytes)} each`;
}

/**
 * Whether a file of `size` bytes could be taken, before its bytes are read:
 * one more than a message may carry, or one too large, is refused at once.
 */
export function refusedBeforeReading(name: string, size: number, limits: ImageLimits, waiting: number): Result<null, string> {
  if (waiting >= limits.maxPerMessage) return err(`Max ${limits.maxPerMessage} ${limits.maxPerMessage === 1 ? 'image' : 'images'}`);
  if (size > limits.maxBytes) return err(`${name}: ${describeSize(size)}, max ${describeSize(limits.maxBytes)}`);
  return ok(null);
}

/** The file's bytes as an attachment, or why they are refused. The type is the one its bytes show, not its name's. */
export function attachment(id: number, name: string, bytes: Uint8Array, limits: ImageLimits): Result<Attachment, string> {
  const checked = checkImage(bytes, limits);
  if (!checked.ok) {
    const reason = checked.error.kind === 'TypeNotAccepted' ? `${TYPE_NAMES[checked.error.mediaType]} not accepted` : describeImageRefusal(checked.error);
    return err(`${name}: ${reason}`);
  }
  return ok({ id, name, mediaType: checked.value, bytes });
}

/** How an attachment is listed: its name, type and size. */
export function describeAttachment(attached: Attachment): string {
  return `${attached.name}, ${TYPE_NAMES[attached.mediaType]}, ${describeSize(attached.bytes.length)}`;
}
