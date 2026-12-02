// What one value in the agent object's SQLite may hold, and the settings that
// must fit in it (PJ3, P7). An image is stored whole, as one row of the
// session store's `blobs` table, so a configuration whose image limit is past
// what one row holds is refused when the session opens, not when an image
// first fails to be stored.

/**
 * The most the platform documents for a string, BLOB or row in a Durable
 * Object's SQLite: 2 MB, taken as 2,000,000 bytes, the smaller reading.
 */
export const SQLITE_MAX_ROW_BYTES = 2_000_000;

/** Room in the row for the rest of it: the image's hash as its key, and SQLite's record header. */
const BLOB_ROW_HEADROOM_BYTES = 1_024;

/** The largest `images.maxBytes` this host takes. */
export const CLOUDFLARE_MAX_IMAGE_BYTES = SQLITE_MAX_ROW_BYTES - BLOB_ROW_HEADROOM_BYTES;

/** Why a configuration's image limit does not fit this host's storage, or nothing when it does. */
export function imageLimitProblem(maxBytes: number): string | undefined {
  if (maxBytes <= CLOUDFLARE_MAX_IMAGE_BYTES) return undefined;
  return `images.maxBytes is ${maxBytes}, and on Cloudflare an image is kept whole as one SQLite row of at most ${SQLITE_MAX_ROW_BYTES} bytes, so the limit must be at most ${CLOUDFLARE_MAX_IMAGE_BYTES}`;
}
