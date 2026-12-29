// One anonymous base volume per open Docker conversation. The loader
// only opens numbered slots selected by the host. A path is opaque hash
// input, never a file name or a command.
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { Socket } from 'node:net';
import type { FileChange, WorkspacePath } from '@fwa/core';
import { clientEnv, initializeVolume, readFileScript, runArgs } from './docker-process.ts';
import { PIECE } from './tree.ts';
import type { CachedFile, Checkout, File, Source, Visible, WriteInput } from './tree.ts';
import { MIN_FILE, planSlots } from './cache-plan.ts';

const LIFETIME = 300;
const IDLE_MS = 60_000;

const loader = String.raw`set -eu
${readFileScript}
cd /fwa-base
command -v sha256sum >/dev/null || exit 0
if [ ! -w . ]; then
  printf 'I\n'
  IFS= read -r setup
  [ "$setup" = CHECK ] && [ -w . ] || exit 74
fi
printf 'Y\n'
# The hash prefix encodes the relative path and a NUL. Never interpret
# those bytes as a filesystem path. Use the same digest as the bridge.
checksum() {
  sum=$({ printf '%s' "$prefix" | base64 -d; cat "$slot"; } | sha256sum)
  printf '%s' "${'$'}{sum%% *}"
}
raw() {
  sum=$(sha256sum < "$slot")
  printf '%s\n' "${'$'}{sum%% *}"
}
while IFS=' ' read -r action slot size prefix before; do
  case "$action" in
    LOAD)
      read_file "$size" "$slot"
      raw ;;
    DROP)
      rm "$slot"
      printf 'S\n' ;;
    MOVE|COPY)
      # Here the third field is the old slot. The destination is
      # either a vacated position or a new file, never a hard link.
      if [ "$action" = COPY ]; then
        read_file "$(wc -c < "$size")" "$slot" < "$size"
      elif [ "$size" != "$slot" ]; then
        mv "$size" "$slot"
      fi
      [ "$(raw)" = "$before" ] || exit 76
      checksum
      printf '\n' ;;
    PATCH)
      [ "$(checksum)" = "$before" ] || exit 76
      while IFS=' ' read -r index length expected; do
        [ "$index" != END ] || break
        read_file "$length" patch
        sum=$(sha256sum < patch)
        [ "${'$'}{sum%% *}" = "$expected" ] || exit 76
        dd if=patch of="$slot" bs=${PIECE} seek="$index" conv=notrunc status=none
        rm patch
      done
      [ "$index" = END ] || exit 76
      if [ "$(wc -c < "$slot")" -gt "$size" ]; then truncate -s "$size" "$slot"; fi
      [ "$(wc -c < "$slot")" -eq "$size" ] || exit 76
      checksum
      printf ' '
      raw ;;
    *) exit 76 ;;
  esac
done`;

export interface CacheLease {
  name: string;
  files: ReadonlyMap<WorkspacePath, CachedFile>;
  savedBytes: number;
}

// The entire base is mounted. A single hidden, removed or replaced
// file disqualifies it, even if a different cached file is still visible.
export function compatible(files: CacheLease['files'], visible: ReadonlyMap<WorkspacePath, Visible>): boolean {
  let index = 0;
  for (const [path, file] of files) {
    if (file.slot !== index++) return false;
    const current = visible.get(path);
    if (current?.kind !== 'File' || current.size !== file.size || current.content.kind !== 'FileContent' ||
        current.content.hash !== file.hash) return false;
  }
  return true;
}

class LoaderClosed extends Error {}

function start(image: string, memory: number, signal: AbortSignal) {
  const name = 'fwa-base-' + randomUUID();
  const args = [...runArgs(name, Math.min(memory, 16 * 1024 * 1024), '/fwa-base'), '--workdir=/fwa-base', '--entrypoint=timeout',
    image, '-k', '2', String(LIFETIME), '/bin/sh', '-c', loader];
  const child = spawn('docker', args, { env: clientEnv(), stdio: ['pipe', 'pipe', 'ignore'] });
  const expires = performance.now() + (LIFETIME - 10) * 1000;
  let alive = true;
  let closing = false;
  let ready: (value: boolean) => void;
  let receive: ((line: string) => void) | undefined;
  const writable = new Promise<boolean>(resolve => { ready = resolve; });
  const closed = new Promise<void>(resolve => {
    child.once('close', () => {
      alive = false;
      ready(false);
      receive?.('');
      resolve();
    });
  });
  const close = async () => {
    if (!alive || closing) return closed;
    closing = true;
    child.ref();
    child.stdin.end();
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      execFile('docker', ['rm', '-fv', name], { env: clientEnv(), timeout: 5000 }, () => {});
    }, 2000);
    await closed;
    clearTimeout(timer);
  };
  const failed = () => { void close(); };
  child.on('error', failed);
  child.stdin.on('error', failed);
  child.stdout.on('error', failed);
  let init = false;
  let started = false;
  let buffered = '';
  child.stdout.on('data', (data: Buffer) => {
    // At most one outstanding request. Docker can fragment a digest.
    buffered += data.toString('latin1');
    if (buffered.length > 130) return failed();
    if (!buffered.endsWith('\n')) return;
    const message = buffered.slice(0, -1);
    buffered = '';
    if (message === 'I' && !init && !started) {
      init = true;
      void initializeVolume(name, signal, '/fwa-base').then(() => child.stdin.write('CHECK\n'), failed);
    } else if (message === 'Y' && !started) {
      started = true;
      ready(true);
    } else if (receive) {
      receive(message);
      receive = undefined;
    } else failed();
  });
  const send: WriteInput = chunk => new Promise((resolve, reject) => {
    child.stdin.write(chunk, error => error ? reject(new LoaderClosed()) : resolve());
  });
  return {
    name, close, writable,
    async exchange(write: (send: WriteInput) => Promise<void>) {
      if (!alive || closing || receive) throw new LoaderClosed();
      const reply = new Promise<string>(resolve => { receive = resolve; });
      await write(send);
      const message = await reply;
      if (!message) throw new LoaderClosed();
      return message;
    },
    usable: () => alive && !closing && performance.now() < expires,
    idle() {
      // An idle helper must not keep CLI processes running. On host
      // death stdin closes and the independent timeout bounds its life.
      child.unref();
      if (child.stdin instanceof Socket) child.stdin.unref();
      if (child.stdout instanceof Socket) child.stdout.unref();
    },
  };
}

export class CheckoutCache {
  private holder: ReturnType<typeof start> | undefined;
  private files = new Map<WorkspacePath, CachedFile>();
  private timer: NodeJS.Timeout | undefined;

  async close() {
    clearTimeout(this.timer);
    const holder = this.holder;
    this.holder = undefined;
    this.files = new Map();
    await holder?.close();
  }

  idle() {
    clearTimeout(this.timer);
    if (this.holder) {
      this.holder.idle();
      this.timer = setTimeout(() => { void this.close(); }, IDLE_MS).unref();
    }
  }

  async prepare(image: string, snapshot: Checkout, memory: number, signal: AbortSignal): Promise<CacheLease | undefined> {
    clearTimeout(this.timer);
    if (!this.holder?.usable()) await this.close();
    signal.throwIfAborted();
    const { slots, pending } = planSlots(this.files, snapshot.visible);
    if (!pending.size && !slots.some(entry => entry.target !== undefined)) {
      await this.close();
      return undefined;
    }
    const holder = this.holder ??= start(image, memory, signal);
    const cancel = () => { void holder.close(); };
    signal.addEventListener('abort', cancel, { once: true });
    let keep = false;
    try {
      if (!await holder.writable) return undefined;
      let savedBytes = 0;
      const next = new Map<WorkspacePath, CachedFile>();
      const transfer = async (action: 'MOVE' | 'COPY', path: WorkspacePath, file: CachedFile) => {
        const slot = next.size;
        const prefix = snapshot.prefix(path);
        const digest = await holder.exchange(send => send(`${action} ${slot} ${file.slot} ${prefix} ${file.raw}\n`));
        if (!/^[0-9a-f]{64}$/.test(digest)) throw new LoaderClosed();
        return { ...file, slot, digest };
      };
      for (const { path, file, target } of slots) {
        signal.throwIfAborted();
        if (target === undefined) {
          if (await holder.exchange(send => send(`DROP ${file.slot}\n`)) !== 'S') return undefined;
          continue;
        }
        const retained = target === path && file.slot === next.size ? file : await transfer('MOVE', target, file);
        next.set(target, retained);
        savedBytes += file.size;
      }
      for (const [path, info] of pending) {
        signal.throwIfAborted();
        const content = info.content;
        if (content.kind !== 'FileContent') throw new Error('invalid checkout file');
        const prior = [...next.values()].find(file => file.hash === content.hash && file.size === info.size);
        if (prior) {
          next.set(path, await transfer('COPY', path, prior));
          savedBytes += info.size;
          continue;
        }
        const slot = next.size;
        const blocks: string[] = [];
        let digest = '';
        const raw = await holder.exchange(async send => {
          await send(`LOAD ${slot} ${info.size}\n`);
          digest = await snapshot.sendFile(path, info, send, blocks);
        });
        if (!/^[0-9a-f]{64}$/.test(raw)) return undefined;
        next.set(path, { slot, size: info.size, hash: content.hash, digest, raw, blocks });
      }
      if (!holder.usable() || !compatible(next, snapshot.visible)) return undefined;
      this.files = next;
      keep = true;
      return { name: holder.name, files: next, savedBytes };
    } catch (error) {
      // A broken Docker pipe is optional. A failed workspace read is not.
      if (error instanceof LoaderClosed && !signal.aborted) return undefined;
      throw error;
    } finally {
      signal.removeEventListener('abort', cancel);
      if (!keep) await this.close();
    }
  }

  // Called only after the command container has exited and the workspace
  // has published the exact staged writes. Failure cannot undo that commit.
  async refresh(root: WorkspacePath, changes: readonly FileChange[], files: ReadonlyMap<WorkspacePath, File | null>,
    source: Source, signal: AbortSignal): Promise<void> {
    const holder = this.holder;
    if (!holder?.usable() || !changes.length) return;
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(2000)]);
    const cancel = () => { void holder.close(); };
    deadline.addEventListener('abort', cancel, { once: true });
    try {
      const next = new Map(this.files);
      for (const change of changes) {
        const { path } = change;
        const prior = next.get(path);
        const file = files.get(path);
        if (!prior || change.kind !== 'Modified' || change.before !== prior.hash ||
            file?.kind !== 'Ranges' || file.size < MIN_FILE || !file.reused) continue;
        deadline.throwIfAborted();
        const blocks = prior.blocks.slice(0, Math.ceil(file.size / PIECE));
        const prefix = Buffer.from(path.slice(root.length + 1) + '\0').toString('base64');
        const receipt = await holder.exchange(async send => {
          await send(`PATCH ${prior.slot} ${file.size} ${prefix} ${prior.digest}\n`);
          for (const part of file.changed) {
            deadline.throwIfAborted();
            const index = part.destination / PIECE;
            blocks[index] = part.digest;
            await send(`${index} ${part.size} ${part.digest}\n`);
            await send(source.read(part.offset, part.size));
          }
          await send('END\n');
        });
        const [digest, raw] = receipt.split(' ');
        if (digest !== file.claimedDigest || !raw || !/^[0-9a-f]{64}$/.test(raw)) throw new LoaderClosed();
        next.set(path, { slot: prior.slot, size: file.size, hash: change.after, digest, raw, blocks });
      }
      // Never publish a partial manifest, including during shutdown.
      if (holder === this.holder && holder.usable()) this.files = next;
    } catch {
      await this.close();
    } finally {
      deadline.removeEventListener('abort', cancel);
    }
  }
}
