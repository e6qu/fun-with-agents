// Renders typed workspace replies for whoever asked (the boundary's other
// direction): readable text for a model, JSON for a program in code mode.

import { APPLICATION_JSON, describeFsError, textPayload, utf8Decode } from '@fwa/core';
import type { EgressResponse, EntryInfo, FileChange, FsReply, Option, Payload, ProcessEnd } from '@fwa/core';
import { encodeJsonBytes, fields, integer, list, string, wire } from '@fwa/codec';

function describeEntry(entry: EntryInfo): string {
  return entry.kind === 'Directory' ? `d ${entry.path}/` : `f ${entry.path} (${entry.size} bytes)`;
}

function describeChange(change: FileChange): string {
  switch (change.kind) {
    case 'Added':
      return `added ${change.path}`;
    case 'Modified':
      return `modified ${change.path}`;
    case 'Removed':
      return `removed ${change.path}`;
    case 'DirectoryAdded':
      return `added directory ${change.path}`;
    case 'DirectoryRemoved':
      return `removed directory ${change.path}`;
  }
}

function changes(list: readonly FileChange[], empty: string): string {
  return list.length === 0 ? empty : list.map(describeChange).join('\n');
}

export function renderFsReplyForModel(reply: FsReply): Payload {
  switch (reply.kind) {
    case 'ReadDone': {
      const decoded = utf8Decode(reply.content.bytes);
      if (decoded.kind === 'NotUtf8') {
        return textPayload(`[binary file: ${reply.info.size} bytes, content hash ${reply.info.content.kind === 'FileContent' ? reply.info.content.hash : 'none'}]`);
      }
      if (reply.coverage.kind === 'PartialBytes') return textPayload(`${decoded.text}\n[partial read]`);
      if (reply.coverage.kind === 'Partial') {
        return textPayload(`${decoded.text}\n[partial read: the file has ${reply.coverage.totalLines} lines]`);
      }
      return reply.content;
    }
    case 'ImportProgress':
      return textPayload(`staged ${reply.received} bytes`);
    case 'Written':
      return textPayload(describeChange(reply.change));
    case 'Edited':
      return textPayload(`${describeChange(reply.change)} (${reply.replacements} replacement${reply.replacements === 1 ? '' : 's'})`);
    case 'Patched':
      return textPayload(`patch applied:\n${changes(reply.changes, 'no file changed')}`);
    case 'Listed':
      return textPayload(reply.entries.length === 0 ? '(empty)' : reply.entries.map(describeEntry).join('\n'));
    case 'Globbed':
      return textPayload(reply.paths.length === 0 ? '(no matches)' : reply.paths.join('\n'));
    case 'Grepped': {
      if (reply.matches.length === 0) return textPayload('(no matches)');
      const lines = reply.matches.map((match) => `${match.path}:${match.line}: ${match.text}`);
      if (reply.completeness === 'Truncated') lines.push('[more matches were not shown; narrow the search]');
      return textPayload(lines.join('\n'));
    }
    case 'Statted': {
      const info = reply.info;
      const hash = info.content.kind === 'FileContent' ? `, content hash ${info.content.hash}` : '';
      return textPayload(`${info.kind === 'Directory' ? 'directory' : 'file'} ${info.path}, ${info.size} bytes, modified ${info.mtime}${hash}`);
    }
    case 'DirectoryMade':
      return textPayload(describeChange(reply.change));
    case 'Removed':
      return textPayload(changes(reply.changes, 'nothing removed'));
    case 'Moved':
      return textPayload(changes(reply.changes, 'nothing moved'));
    case 'Snapshotted':
      return textPayload(`snapshot ${reply.sealed} taken`);
    case 'Rewound':
      return textPayload(`rewound; ${reply.dropped.length} layer${reply.dropped.length === 1 ? '' : 's'} dropped`);
    case 'Forked':
      return textPayload(`forked layer ${reply.opened}`);
    case 'FileVersions':
      return textPayload(reply.files.map(file => file.path).join('\n'));
    case 'Diffed':
      return textPayload(changes(reply.changes, 'no changes'));
    case 'Merged':
      return textPayload(changes(reply.changes, 'nothing to merge'));
    case 'Sealed':
      return textPayload(`sealed ${reply.layer}`);
    case 'SnapshotsDescribed':
      return textPayload(`${reply.snapshots.length} snapshot${reply.snapshots.length === 1 ? '' : 's'} described`);
    case 'FsFailed':
      return textPayload(describeFsError(reply.error));
  }
}

export function renderFsReplyForCode(reply: FsReply): Payload {
  return { mediaType: APPLICATION_JSON, bytes: encodeJsonBytes(wire.fsReply, reply) };
}

function decodeLossless(bytes: Uint8Array): string {
  const decoded = utf8Decode(bytes);
  return decoded.kind === 'Text' ? decoded.text : `[${bytes.length} bytes of binary output]`;
}

/** What a model sees when a program ends: how it ended, its return value, and its output. */
export function renderProcessForModel(end: ProcessEnd, stdout: Uint8Array, stderr: Uint8Array, value: Option<string>): Payload {
  const lines: string[] = [];
  switch (end.kind) {
    case 'Exited':
      if (end.code !== 0) lines.push(`exit code ${end.code}`);
      break;
    case 'LimitExceeded':
      lines.push(`the process was ended: it exceeded its ${end.limit.toLowerCase()} limit`);
      break;
    case 'Killed':
      lines.push(`the process was killed: ${end.detail}`);
      break;
  }
  if (value.kind === 'Some') lines.push(`returned: ${value.value}`);
  if (stdout.length > 0) lines.push(`stdout:\n${decodeLossless(stdout)}`);
  if (stderr.length > 0) lines.push(`stderr:\n${decodeLossless(stderr)}`);
  if (lines.length === 0) lines.push('(no output)');
  return textPayload(lines.join('\n'));
}

/** What a model sees of an HTTP response: status, headers, then the body. */
export function renderResponseForModel(response: EgressResponse): Payload {
  const headers = response.headers.map((header) => `${header.name}: ${header.value}`).join('\n');
  return textPayload(`HTTP ${response.status}\n${headers}\n\n${decodeLossless(response.body.bytes)}`);
}

interface ResponseForCode {
  readonly status: number;
  readonly headers: readonly { readonly name: string; readonly value: string }[];
  readonly body: string;
}

const responseForCode = fields<ResponseForCode>({ status: integer, headers: list(fields({ name: string, value: string })), body: string });

export function renderResponseForCode(response: EgressResponse): Payload {
  return {
    mediaType: APPLICATION_JSON,
    bytes: encodeJsonBytes(responseForCode, { status: response.status, headers: response.headers, body: decodeLossless(response.body.bytes) }),
  };
}
