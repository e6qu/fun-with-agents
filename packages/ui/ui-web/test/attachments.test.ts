import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ImageLimits } from '@fwa/core';
import { acceptedTypes, attachment, describeAttachment, describeImageLimits, refusedBeforeReading } from '../src/pure/attachments.ts';

const LIMITS: ImageLimits = { mediaTypes: ['image/png', 'image/jpeg'], maxBytes: 64, maxPerMessage: 2 };
const PNG = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3);
const GIF = Uint8Array.of(0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 2);

test('PJ3, 21.4: the composer offers the configured image types and says the limits in words', () => {
  assert.equal(acceptedTypes(LIMITS), 'image/png,image/jpeg');
  assert.equal(describeImageLimits(LIMITS), 'up to 2, 64 bytes each');
  assert.equal(describeImageLimits({ mediaTypes: ['image/webp'], maxBytes: 4_800_000, maxPerMessage: 8 }), 'up to 8, 4.8 MB each');
});

test('PJ3: a file the limits do not take is refused, by name, with the reason; one they take is attached as the type its bytes show', () => {
  assert.deepEqual(refusedBeforeReading('a.png', 64, LIMITS, 1), { ok: true, value: null });
  assert.deepEqual(refusedBeforeReading('big.png', 65, LIMITS, 0), { ok: false, error: 'big.png: 65 bytes, max 64 bytes' });
  assert.deepEqual(refusedBeforeReading('third.png', 1, LIMITS, 2), { ok: false, error: 'Max 2 images' });
  assert.deepEqual(attachment(1, 'notes.txt', new TextEncoder().encode('hello'), LIMITS), { ok: false, error: 'notes.txt: not a PNG, JPEG, GIF or WebP image' });
  assert.deepEqual(attachment(1, 'cat.gif', GIF, LIMITS), { ok: false, error: 'cat.gif: GIF not accepted' });
  // The name says JPEG; the bytes say PNG, and the bytes are believed.
  const taken = attachment(7, 'photo.jpg', PNG, LIMITS);
  assert.ok(taken.ok);
  assert.deepEqual([taken.value.id, taken.value.mediaType, describeAttachment(taken.value)], [7, 'image/png', 'photo.jpg, PNG, 11 bytes']);
});
