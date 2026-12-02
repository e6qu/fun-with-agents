// The image limit the Cloudflare host takes (PJ3, P7): an image is kept whole
// as one row of the agent object's SQLite.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CLOUDFLARE_MAX_IMAGE_BYTES, SQLITE_MAX_ROW_BYTES, imageLimitProblem } from '../src/agent/stored-values.ts';

test('PJ3 on Cloudflare: an image limit past what one SQLite row holds is refused, with the largest the host takes', () => {
  assert.ok(CLOUDFLARE_MAX_IMAGE_BYTES < SQLITE_MAX_ROW_BYTES);
  assert.equal(imageLimitProblem(CLOUDFLARE_MAX_IMAGE_BYTES), undefined);
  assert.equal(imageLimitProblem(1), undefined);
  assert.equal(
    imageLimitProblem(5_000_000),
    `images.maxBytes is 5000000, and on Cloudflare an image is kept whole as one SQLite row of at most 2000000 bytes, so the limit must be at most ${CLOUDFLARE_MAX_IMAGE_BYTES}`,
  );
  assert.match(imageLimitProblem(CLOUDFLARE_MAX_IMAGE_BYTES + 1) ?? '', /must be at most/);
});
