// Trusted worker supervisor. Each connection owns one fresh directory and one
// confined realm. It receives no session store, inference keys or host paths.
import { timingSafeEqual } from 'node:crypto';
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { DatabaseSync } from 'node:sqlite';
import { LayerId } from '@fwa/core';
import { parseJson } from '@fwa/codec';
import { observer } from '@fwa/runtime';
import { nodeHost } from '../../hosts/node-host.ts';
import { startRealmProcess } from '../../realm/node-workspace.ts';
import type { RealmProcess } from '../../realm/node-workspace.ts';
import { realmOptionsFor } from '../../realm/realm-files.ts';
import { sandboxSettings } from '../sandbox-protocol.ts';
import type { SandboxSettings } from '../pure/sandbox-rules.ts';
import { silentTelemetry } from '../../session/ports.ts';
import { BLOCK, MAX_FRAME, MAX_IMAGE, block, commit, decodeBlock, hash } from './replica.ts';

export interface Channel {
  send(text: string): Promise<void>;
  close(): void;
}

export function worker(channel: Channel, token: string) {
  let phase: 'auth' | 'open' | 'restore' | 'run' | 'closed' = 'auth';
  let directory = '';
  let file = '';
  let settings: SandboxSettings | undefined;
  let realm: RealmProcess | undefined;
  let source: DatabaseSync | undefined;
  let pin: LayerId | undefined;
  let bytes = 0;
  let hashes: string[] = [];
  let version: unknown;
  let output = Promise.resolve();
  let queued = 0;
  const timer = setTimeout(() => stop(), 10_000);
  let watchdog: ReturnType<typeof setTimeout> | undefined;

  function stop() {
    if (phase === 'closed') return;
    phase = 'closed';
    clearTimeout(timer);
    clearTimeout(watchdog);
    // A failed cleanup on one connection must not stop other conversations.
    for (const cleanup of [
      () => realm?.kill(),
      () => source?.close(),
      () => { if (directory) rmSync(directory, { recursive: true, force: true, maxRetries: 3 }); },
      () => channel.close(),
    ]) {
      try { cleanup(); } catch { process.emitWarning('sandbox worker cleanup failed'); }
    }
  }

  // The reader sees committed WAL pages. Serialize inside a read transaction
  // so the size check and snapshot use the same consistent database image.
  async function publish(line: string) {
    if (phase !== 'run') return;
    const db = source ??= new DatabaseSync(file, { readOnly: true });
    const current = db.prepare('PRAGMA data_version').get()?.['data_version'];
    if (current !== version) {
      version = current;
      db.exec('BEGIN');
      let image: Uint8Array;
      try {
        const pages = Number(db.prepare('PRAGMA page_count').get()?.['page_count']);
        const size = Number(db.prepare('PRAGMA page_size').get()?.['page_size']);
        if (pages * size > MAX_IMAGE) throw new Error('workspace exceeds worker limit');
        image = db.serialize();
      } finally {
        db.exec('ROLLBACK');
      }
      if (!image.length || image.length > MAX_IMAGE) throw new Error('invalid workspace size');
      const next: string[] = [];
      for (let offset = 0; offset < image.length; offset += BLOCK) {
        const data = image.subarray(offset, offset + BLOCK);
        const index = next.length;
        const digest = hash(data);
        next.push(digest);
        if (hashes[index] !== digest) {
          await channel.send(block(index, data));
          if (phase !== 'run') return;
        }
      }
      await channel.send(commit(image.length, next));
      if (phase !== 'run') return;
      hashes = next;
    }
    await channel.send('R' + line);
  }

  function message(line: string) {
    if (phase === 'closed') return;
    try {
      if (Buffer.byteLength(line) > MAX_FRAME) return stop();
      if (phase === 'auth') {
        const expected = Buffer.from('FWA1 ' + token);
        const got = Buffer.from(line);
        if (got.length !== expected.length || !timingSafeEqual(got, expected)) return stop();
        clearTimeout(timer);
        watchdog = setTimeout(stop, 90_000);
        phase = 'open';
        void channel.send('A').catch(stop);
        return;
      }
      watchdog?.refresh();
      if (line === '?') {
        void channel.send('!').catch(stop);
        return;
      }
      if (phase === 'open' && line.startsWith('S')) {
        const parsed = parseJson(sandboxSettings, line.slice(1));
        if (!parsed.ok) return stop();
        settings = parsed.value;
        directory = mkdtempSync(join(tmpdir(), 'fwa-worker-'));
        file = join(directory, 'workspace.sqlite');
        phase = 'restore';
        return;
      }
      if (phase === 'restore' && line.startsWith('P')) {
        const root = line.slice(1);
        if (pin !== undefined || bytes || !LayerId.is(root)) return stop();
        pin = root;
        return;
      }
      if (phase === 'restore' && line.startsWith('B')) {
        const { index, data } = decodeBlock(line);
        if (bytes !== index * BLOCK) return stop();
        appendFileSync(file, data, { mode: 0o600 });
        hashes.push(hash(data));
        bytes += data.length;
        return;
      }
      if (phase === 'restore' && settings && line === commit(bytes, hashes)) {
        phase = 'run';
        realm = startRealmProcess(nodeHost(), realmOptionsFor(file, settings), {
          line: reply => {
            queued += Buffer.byteLength(reply);
            if (queued > MAX_FRAME) return stop();
            output = output.then(async () => {
              await publish(reply);
              queued -= Buffer.byteLength(reply);
            }).catch(stop);
          },
          ended: stop,
        }, observer(silentTelemetry, 'realm', Date.now), pin !== undefined ? { kind: 'Match', root: pin } : bytes ? { kind: 'Reopen' } : undefined);
        return;
      }
      if (phase === 'run' && line.startsWith('R') && !line.includes('\n')) {
        realm?.send(line.slice(1));
        return;
      }
      stop();
    } catch {
      stop();
    }
  }
  return { message, ended: stop };
}
