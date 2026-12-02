// What the session tells its host, as the frame a client following that
// conversation would receive: `fwa run --events jsonl` writes these, one per
// line, so a program reads a run as it would read a follow (21.4).

import type { client } from '@fwa/codec';
import { DIRECTORY } from '@fwa/runtime';
import type { SessionNotice } from '@fwa/runtime';

export function noticeFrame(notice: SessionNotice): client.Frame {
  switch (notice.kind) {
    case 'Event':
      return { kind: 'Event', conversation: notice.actor, event: { kind: 'Agent', event: notice.event } };
    case 'WorkflowEvent':
      return { kind: 'Event', conversation: notice.actor, event: { kind: 'Workflow', event: notice.event } };
    case 'DirectoryEvent':
      return { kind: 'Event', conversation: DIRECTORY, event: { kind: 'Directory', event: notice.event } };
    case 'Delta':
      return { kind: 'Delta', conversation: notice.actor, text: notice.text };
    case 'Fault':
      return { kind: 'Fault', conversation: notice.actor, detail: notice.detail };
  }
}
