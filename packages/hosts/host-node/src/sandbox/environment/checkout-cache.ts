// One anonymous base volume per open Docker conversation. The loader
// accepts only numbered files from the host, never a program or a path.
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { Socket } from 'node:net';
import type { WorkspacePath } from '@fwa/core';
import { clientEnv, initializeVolume, readFileScript, runArgs } from './docker-process.ts';
import type { CachedFile, Checkout, Visible, WriteInput } from './tree.ts';

const MIN_FILE = 4 * 1024 * 1024;
const LIFETIME = 300;
const IDLE_MS = 60_000;

const loader = String.raw`set -eu
${readFileScript}
cd /fwa-base
command -v sha256sum >/dev/null || exit 0
if [ ! -w . ]; then
  printf I
  IFS= read -r setup
  [ "$setup" = CHECK ] && [ -w . ] || exit 74
fi
printf Y
i=0
while IFS= read -r size; do
  [ "$size" != END ] || break
  read_file "$size" "$i"
  i=$((i + 1))
done
[ "$size" = END ]
printf S
IFS= read -r stop || exit 0`;

export interface CacheLease {
  name: string;
  files: ReadonlyMap<WorkspacePath, CachedFile>;
  savedBytes: number;
}

// The entire base is mounted. A single hidden, removed or replaced
// file disqualifies it, even if a different cached file is still visible.
export function compatible(files: CacheLease['files'], visible: ReadonlyMap<WorkspacePath, Visible>): boolean {
  for (const [path, file] of files) {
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
  let loaded: (value: boolean) => void;
  const writable = new Promise<boolean>(resolve => { ready = resolve; });
  const complete = new Promise<boolean>(resolve => { loaded = resolve; });
  const closed = new Promise<void>(resolve => {
    child.once('close', () => {
      alive = false;
      ready(false);
      loaded(false);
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
  child.stdout.on('data', (data: Buffer) => {
    const message = data.toString('latin1');
    if (message === 'I' && !init) {
      init = true;
      void initializeVolume(name, signal, '/fwa-base').then(() => child.stdin.write('CHECK\n'), failed);
    } else if (message === 'Y') ready(true);
    else if (message === 'S') loaded(true);
    else failed();
  });
  const send: WriteInput = chunk => new Promise((resolve, reject) => {
    child.stdin.write(chunk, error => error ? reject(new LoaderClosed()) : resolve());
  });
  return {
    name, close, writable, complete, send,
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
    const candidates = [...snapshot.visible].filter(([, info]) => info.kind === 'File' && info.size >= MIN_FILE);
    if (this.holder?.usable() && candidates.length === this.files.size && compatible(this.files, snapshot.visible)) {
      return { name: this.holder.name, files: this.files, savedBytes: candidates.reduce((sum, [, info]) => sum + info.size, 0) };
    }
    await this.close();
    signal.throwIfAborted();
    if (!candidates.length) return undefined;
    const holder = this.holder = start(image, memory, signal);
    const cancel = () => { void holder.close(); };
    signal.addEventListener('abort', cancel, { once: true });
    let keep = false;
    try {
      if (!await holder.writable) return undefined;
      for (const [path, info] of candidates) {
        signal.throwIfAborted();
        if (info.content.kind !== 'FileContent') throw new Error('invalid checkout file');
        await holder.send(info.size + '\n');
        const blocks: string[] = [];
        const digest = await snapshot.sendFile(path, info, holder.send, blocks);
        this.files.set(path, { slot: this.files.size, size: info.size, hash: info.content.hash, digest, blocks });
      }
      await holder.send('END\n');
      if (!await holder.complete || !holder.usable()) return undefined;
      keep = true;
      return { name: holder.name, files: this.files, savedBytes: 0 };
    } catch (error) {
      // A broken Docker pipe is optional. A failed workspace read is not.
      if (error instanceof LoaderClosed && !signal.aborted) return undefined;
      throw error;
    } finally {
      signal.removeEventListener('abort', cancel);
      if (!keep) await this.close();
    }
  }
}
