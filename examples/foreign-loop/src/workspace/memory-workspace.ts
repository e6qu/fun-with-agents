// The workspace, as a map in memory: one layer, files only. It performs the
// file requests the two tools of this loop make (read and write) and stat;
// every other request is not one it can perform, and says so.

import { TEXT_PLAIN, WorkspacePath, hashBytes, textPayload, utf8Decode } from '@fwa/core';
import type { EntryInfo, FsReply, FsRequest, LayerId, Millis, Payload } from '@fwa/core';

export type Performed = { readonly kind: 'Replied'; readonly reply: FsReply } | { readonly kind: 'NotSupported'; readonly request: FsRequest['kind'] };

export class MemoryWorkspace {
  private readonly layer: LayerId;
  private readonly files = new Map<WorkspacePath, { readonly bytes: Uint8Array; readonly mtime: Millis }>();

  constructor(layer: LayerId) {
    this.layer = layer;
  }

  /** The text of a file, for whoever drives the loop to look at. */
  text(path: string): string | undefined {
    const file = WorkspacePath.is(path) ? this.files.get(path) : undefined;
    if (file === undefined) return undefined;
    const decoded = utf8Decode(file.bytes);
    return decoded.kind === 'Text' ? decoded.text : undefined;
  }

  perform(request: FsRequest, now: Millis): Performed {
    if (request.kind !== 'Read' && request.kind !== 'Write' && request.kind !== 'Stat') return { kind: 'NotSupported', request: request.kind };
    if (request.layer !== this.layer) return replied({ kind: 'FsFailed', error: { kind: 'LayerNotFound', layer: request.layer } });
    const existing = this.files.get(request.path);
    switch (request.kind) {
      case 'Read':
        if (existing === undefined) return replied({ kind: 'FsFailed', error: { kind: 'NotFound', path: request.path } });
        if (request.range.kind !== 'Whole') return replied({ kind: 'FsFailed', error: { kind: 'InvalidRange', detail: 'this workspace reads whole files only' } });
        return replied({ kind: 'ReadDone', info: info(request.path, existing.bytes, existing.mtime), content: { mediaType: TEXT_PLAIN, bytes: existing.bytes }, coverage: { kind: 'Whole' } });
      case 'Stat':
        if (existing === undefined) return replied({ kind: 'FsFailed', error: { kind: 'NotFound', path: request.path } });
        return replied({ kind: 'Statted', info: info(request.path, existing.bytes, existing.mtime) });
      case 'Write': {
        if (existing !== undefined && request.mode === 'Create') return replied({ kind: 'FsFailed', error: { kind: 'AlreadyExists', path: request.path } });
        if (existing === undefined && request.mode === 'Overwrite') return replied({ kind: 'FsFailed', error: { kind: 'NotFound', path: request.path } });
        const bytes = request.content.bytes;
        this.files.set(request.path, { bytes, mtime: now });
        const after = hashBytes(bytes);
        return replied({ kind: 'Written', change: existing === undefined ? { kind: 'Added', path: request.path, hash: after } : { kind: 'Modified', path: request.path, before: hashBytes(existing.bytes), after } });
      }
    }
  }
}

function replied(reply: FsReply): Performed {
  return { kind: 'Replied', reply };
}

function info(path: WorkspacePath, bytes: Uint8Array, mtime: Millis): EntryInfo {
  return { path, kind: 'File', size: bytes.length, mode: 0o644, mtime, content: { kind: 'FileContent', hash: hashBytes(bytes) } };
}

/**
 * What the model is shown of a reply. The core keeps the reply and records the
 * rendering as the tool's result; how a reply reads is the shell's choice.
 */
export function renderReply(reply: FsReply): Payload {
  switch (reply.kind) {
    case 'ReadDone':
      return reply.content;
    case 'Written':
      return textPayload(`${reply.change.kind === 'Added' ? 'created' : 'wrote'} ${reply.change.path}`);
    case 'Statted':
      return textPayload(`${reply.info.path}: ${reply.info.size} bytes`);
    case 'FsFailed':
      return textPayload(`failed: ${reply.error.kind}${'path' in reply.error ? ` ${reply.error.path}` : ''}`);
    default:
      return textPayload(reply.kind);
  }
}
