// Trusted worker supervisor. Each connection owns one fresh directory and one
// confined realm. It receives no session store, inference keys or host paths.
import { timingSafeEqual } from 'node:crypto';
import { appendFileSync, closeSync, fstatSync, mkdtempSync, openSync, readSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { backup, DatabaseSync } from 'node:sqlite';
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
  let copying = false;
  let pin: LayerId | undefined;
  let bytes = 0;
  let hashes: string[] = [];
  let version: unknown;
  let output = Promise.resolve();
  let queued = 0;
  const timer = setTimeout(() => stop(), 10_000);
  let watchdog: ReturnType<typeof setTimeout> | undefined;

  function releaseFiles() {
    try { source?.close(); } finally {
      if (directory) rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
    }
  }

  function stop() {
    if (phase === 'closed') return;
    phase = 'closed';
    clearTimeout(timer);
    clearTimeout(watchdog);
    // A failed cleanup on one connection must not stop other conversations.
    for (const cleanup of [
      () => realm?.kill(),
      // Node still owns the database handle while backup is in flight.
      () => { if (!copying) releaseFiles(); },
      () => channel.close(),
    ]) {
      try { cleanup(); } catch { process.emitWarning('sandbox worker cleanup failed'); }
    }
  }

  // Hold a consistent WAL read snapshot only during the disk copy.
  // Network backpressure must not pin the writer's WAL or a whole image.
  const active = () => phase === 'run';
  async function publish(line: string) {
    if (!active()) return;
    const db = source ??= new DatabaseSync(file, { readOnly: true });
    const current = db.prepare('PRAGMA data_version').get()?.['data_version'];
    if (current !== version) {
      version = current;
      const snapshot = join(directory, 'pending.sqlite');
      copying = true;
      let length: number;
      try {
        db.exec('BEGIN');
        try {
          const pages = Number(db.prepare('PRAGMA page_count').get()?.['page_count']);
          const size = Number(db.prepare('PRAGMA page_size').get()?.['page_size']);
          length = pages * size;
          if (!Number.isSafeInteger(length) || length < 1 || length > MAX_IMAGE) throw new Error('invalid workspace size');
          await backup(db, snapshot, { rate: 128 });
        } finally { db.exec('ROLLBACK'); }
      } finally {
        copying = false;
        if (!active()) releaseFiles();
      }
      if (!active()) return;
      const fd = openSync(snapshot, 'r');
      try {
        unlinkSync(snapshot);
        if (fstatSync(fd).size !== length) throw new Error('incomplete workspace snapshot');
        const next: string[] = [];
        const buffer = Buffer.allocUnsafe(BLOCK);
        for (let offset = 0; offset < length; offset += BLOCK) {
          const data = buffer.subarray(0, Math.min(BLOCK, length - offset));
          for (let i = 0; i < data.length;) {
            const n = readSync(fd, data, i, data.length - i, offset + i);
            if (!n) throw new Error('incomplete workspace snapshot');
            i += n;
          }
          const index = next.length;
          const digest = hash(data);
          next.push(digest);
          if (hashes[index] !== digest) {
            await channel.send(block(index, data));
            if (!active()) return;
          }
        }
        await channel.send(commit(length, next));
        if (!active()) return;
        hashes = next;
      } finally { closeSync(fd); }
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
