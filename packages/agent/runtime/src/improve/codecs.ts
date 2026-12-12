// The wire shapes of the repository host's REST API (18.3), and the JSON of a
// record on its way out (X6). This is a boundary: text from another system is
// parsed here into the few values the proposal flow uses, and nothing else of
// it is kept. No client library is involved.

import { err, none, ok, some } from '@fwa/core';
import type { NonEmptyArray, Option, Result, TypeShape } from '@fwa/core';
import { deferred, fields, integer, list, literal, nonEmptyList, parseError, parseJson, string } from '@fwa/codec';
import type { Codec, FieldCodecs, ParseError } from '@fwa/codec';

type Structure = { readonly [key: string]: unknown };

export function isStructure(input: unknown): input is Structure {
  return typeof input === 'object' && input !== null && !Array.isArray(input);
}

/**
 * A structure of which only the named fields are read. A host or service adds
 * fields to its answers over time; they are ignored, where `fields` would refuse them.
 */
export function among<T>(codecs: FieldCodecs<T>): Codec<T> {
  const strict = fields<T>(codecs);
  return {
    get shape(): TypeShape {
      return strict.shape;
    },
    read: (input, path) => {
      if (!isStructure(input)) return err(parseError(path, 'a structure', input));
      const known: { [key: string]: unknown } = {};
      for (const key of Object.keys(codecs)) {
        if (key in input) known[key] = input[key];
      }
      return strict.read(known, path);
    },
    encode: strict.encode,
  };
}

// --- what the host answers --------------------------------------------------------------

export interface CommitAnswer {
  readonly sha: string;
  readonly tree: { readonly sha: string };
}

// The codecs of what is sent and answered are built at the first request to the code host, not when the session opens (3.8).

/** `GET /repos/{owner}/{repo}/git/commits/{sha}`. */
export const commitAnswer: Codec<CommitAnswer> = deferred(() => among<CommitAnswer>({ sha: string, tree: among<{ readonly sha: string }>({ sha: string }) }));

export interface CreatedObject {
  readonly sha: string;
}

/** The answer to creating a blob, a tree or a commit. */
export const createdObject: Codec<CreatedObject> = deferred(() => among<CreatedObject>({ sha: string }));

export interface PullRequestAnswer {
  readonly number: number;
  readonly html_url: string;
}

export const pullRequestAnswer: Codec<PullRequestAnswer> = deferred(() => among<PullRequestAnswer>({ number: integer, html_url: string }));

export const pullRequestList: Codec<readonly PullRequestAnswer[]> = deferred(() => list(pullRequestAnswer));

export interface HostError {
  readonly message: string;
}

/** What the host sends with a status that is not a success. */
export const hostError: Codec<HostError> = deferred(() => among<HostError>({ message: string }));

// --- what is sent to the host -------------------------------------------------------------

export interface BlobRequest {
  readonly content: string;
  readonly encoding: 'utf-8';
}

export const blobRequest: Codec<BlobRequest> = deferred(() => fields<BlobRequest>({ content: string, encoding: literal('utf-8') }));

export interface TreeEntry {
  readonly path: string;
  readonly mode: '100644';
  readonly type: 'blob';
  /** The blob that is the file's content. `None` removes the file from the tree. */
  readonly sha: Option<string>;
}

/** A blob's hash, or JSON `null`: how the host is told to remove a path. */
const shaOrNull: Codec<Option<string>> = {
  // The shape language has no word for null; it is the option that is not text.
  shape: { kind: 'Union', options: [string.shape, { kind: 'Unknown' }] },
  read: (input, path) => {
    if (input === null) return ok(none);
    const parsed = string.read(input, path);
    return parsed.ok ? ok(some(parsed.value)) : parsed;
  },
  encode: (value) => (value.kind === 'Some' ? string.encode(value.value) : 'null'),
};

export interface TreeRequest {
  readonly base_tree: string;
  readonly tree: NonEmptyArray<TreeEntry>;
}

export const treeRequest: Codec<TreeRequest> = deferred(() =>
  fields<TreeRequest>({
    base_tree: string,
    tree: nonEmptyList(fields<TreeEntry>({ path: string, mode: literal('100644'), type: literal('blob'), sha: shaOrNull })),
  }),
);

export interface Signature {
  readonly name: string;
  readonly email: string;
  /** ISO 8601. Stated, so that the same commit sent twice is the same commit. */
  readonly date: string;
}

export interface CommitRequest {
  readonly message: string;
  readonly tree: string;
  readonly parents: NonEmptyArray<string>;
  readonly author: Signature;
  readonly committer: Signature;
}

const signature: Codec<Signature> = fields<Signature>({ name: string, email: string, date: string });

export const commitRequest: Codec<CommitRequest> = deferred(() => fields<CommitRequest>({ message: string, tree: string, parents: nonEmptyList(string), author: signature, committer: signature }));

export interface RefRequest {
  readonly ref: string;
  readonly sha: string;
}

export const refRequest: Codec<RefRequest> = deferred(() => fields<RefRequest>({ ref: string, sha: string }));

export interface PullRequestRequest {
  readonly title: string;
  readonly head: string;
  readonly base: string;
  readonly body: string;
}

export const pullRequestRequest: Codec<PullRequestRequest> = deferred(() => fields<PullRequestRequest>({ title: string, head: string, base: string, body: string }));

// --- redaction of JSON on its way out (X6) ---------------------------------------------------

function redactValue(value: unknown, redact: (text: string) => string): unknown {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map((item: unknown) => redactValue(item, redact));
  if (isStructure(value)) {
    const out: { [key: string]: unknown } = {};
    for (const key of Object.keys(value)) out[redact(key)] = redactValue(value[key], redact);
    return out;
  }
  return value;
}

/**
 * Redacts every text inside a JSON document: each string is redacted as the
 * text it stands for, then the document is written again. Redacting the JSON
 * text itself would miss a secret that JSON writes with an escape.
 */
export function redactJson(jsonText: string, redact: (text: string) => string): Result<string, ParseError> {
  const anything: Codec<unknown> = { shape: { kind: 'Unknown' }, read: (input) => ok(input), encode: (value) => JSON.stringify(value) };
  const parsed = parseJson(anything, jsonText);
  if (!parsed.ok) return parsed;
  return ok(anything.encode(redactValue(parsed.value, redact)));
}
