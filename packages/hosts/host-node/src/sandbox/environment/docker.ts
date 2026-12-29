// Operator-selected Linux image. Docker only receives an image ID, fixed
// resource settings, the shell command and a streamed project copy.
import { execFile, spawn } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { randomUUID } from 'node:crypto';
import { clientEnv, initializeVolume, readFileScript, runArgs } from './docker-process.ts';
import { MIN_FILE } from './cache-plan.ts';
import { CheckoutCache } from './checkout-cache.ts';
import type { CacheLease } from './checkout-cache.ts';
import { promisify } from 'node:util';
import { WorkspacePath, describeFsError, jsonPayload, none } from '@fwa/core';
import type { ExecRequest, HostCallResult, ProcessEnd } from '@fwa/core';
import type { ProcessResult, Store } from '@fwa/ports';
import type { ShellEnvironment } from '@fwa/runtime';
import { checkout, editsFor, MAX_TRANSFER, OutputLimit, PIECE, publish, resultSpool, unpack } from './tree.ts';

const transfer = channel('fwa.docker.transfer');

export async function inspectImage(image: string): Promise<string> {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9:_.@/-]{0,511}$/.test(image)) throw new Error('invalid Docker image name');
  const { stdout } = await promisify(execFile)('docker', ['image', 'inspect', image], { timeout: 15_000, env: clientEnv() });
  const result: unknown = JSON.parse(stdout);
  const info: unknown = Array.isArray(result) && result.length === 1 ? result[0] : undefined;
  if (!info || typeof info !== 'object' || !('Id' in info) || typeof info.Id !== 'string' ||
      !/^sha256:[0-9a-f]{64}$/.test(info.Id) || !('Os' in info) || info.Os !== 'linux' ||
      !('Config' in info) || !info.Config || typeof info.Config !== 'object') throw new Error('expected one local Linux image');
  if ('Volumes' in info.Config && info.Config.Volumes && Object.keys(info.Config.Volumes).length) {
    throw new Error('use a Docker environment image without declared volumes');
  }
  return info.Id;
}

// Inside find -exec (single-quoted). Unchanged blocks return only a
// digest. The host checks it against its own manifest for this path.
const emitBlocks = String.raw`key=$(printf "%s" "$name" | sha256sum)
        manifest="$FWA_PIPE/blocks-${'$'}{key%% *}"
        if [ -f "$manifest" ] && [ ! -L "$manifest" ]; then
          printf "P\000%s\000%s\000%s\000%s\000" "$kind" "$name" "$n" "$digest"
          i=0
          while [ $((i * ${PIECE})) -lt "$n" ]; do
            IFS= read -r original || original=""
            hash=$(dd if="$file" bs=${PIECE} skip="$i" count=1 status=none | sha256sum)
            hash=${'$'}{hash%% *}
            if [ "$hash" = "$original" ]; then
              printf "R\000%s\000" "$hash"
            else
              printf "B\000%s\000" "$hash"
              dd if="$file" bs=${PIECE} skip="$i" count=1 status=none
            fi
            i=$((i + 1))
          done < "$manifest"
          continue
        fi`;

// The script is constant. File names and data arrive on stdin, the command
// as one argument to the container shell. Preserve trailing newlines in names.
// Refuse links and special files. No output is extracted onto the host.
const bridge = String.raw`set -eu
${readFileScript}
cd /workspace
if [ "$3" = cache ]; then
  # The host asks for a read-only mount. Check it before copying or running.
  readonly_base=no
  while read -r id parent device root mount flags rest; do
    if [ "$mount" = /fwa-base ]; then
      case "$flags" in ro|ro,*) readonly_base=yes ;; esac
    fi
  done < /proc/self/mountinfo
  [ "$readonly_base" = yes ] || exit 76
  # The entire volume is readable. Count even dotfiles and reject any
  # residue from a failed refresh. Each numbered slot is checked below.
  entries=0
  for entry in /fwa-base/* /fwa-base/.[!.]* /fwa-base/..?*; do
    [ ! -L "$entry" ] || exit 76
    [ -e "$entry" ] || continue
    [ -f "$entry" ] || exit 76
    entries=$((entries + 1))
  done
  [ "$entries" -eq "$4" ] || exit 76
fi
if [ ! -w . ]; then
  printf 'INIT\n'
  IFS= read -r setup
  [ "$setup" = CHECK ] && [ -w . ] || exit 74
fi
logs=$(mktemp -d /tmp/fwa.XXXXXXXX)
export FWA_PIPE="$logs"
printf 'READY\n'
while IFS=' ' read -r kind encoded data slot digest raw; do
  [ "$kind" != END ] || break
  name=$(printf '%s' "$encoded" | base64 -d && printf .)
  name="./${'$'}{name%.}"
  case "$kind" in
    D) mkdir "$name" ;;
    C|Y) [ "$(wc -c < "/fwa-base/$slot")" -eq "$data" ] || exit 76
         read_file "$data" "$name" < "/fwa-base/$slot"
         sum=$({ printf '%s\000' "${'$'}{name#./}"; cat "$name"; } | sha256sum)
         [ "${'$'}{sum%% *}" = "$digest" ] || exit 76
         : > "$logs/seen-$digest"
         sum=$(sha256sum < "$name")
         [ "${'$'}{sum%% *}" = "$raw" ] || exit 76
         : > "$logs/blob-$raw"
         : > "$logs/has-base"
         key=$(printf "%s" "${'$'}{name#./}" | sha256sum)
         manifest="$logs/blocks-${'$'}{key%% *}"
         count=$(((data + ${PIECE} - 1) / ${PIECE}))
         dd bs=65 count="$count" iflag=fullblock status=none > "$manifest"
         [ "$(wc -c < "$manifest")" -eq $((count * 65)) ] || exit 76
         if [ "$kind" = Y ]; then chmod +x "$name"; fi ;;
    F|X) read_file "$data" "$name"
         if [ "$data" -ge ${PIECE} ]; then
           IFS= read -r digest
           : > "$logs/seen-$digest"
         fi
         if [ "$kind" = X ]; then chmod +x "$name"; fi ;;
    *) exit 70 ;;
  esac
done
[ "$kind" = END ]
export PATH="$logs:$PATH"
mkfifo "$logs/request" "$logs/reply"
cat > "$logs/fwa-fetch" <<'FETCH'
#!/bin/sh
set -eu
cd "$FWA_PIPE"
mkdir busy || exit 75
trap 'rmdir busy' EXIT
if [ "$#" = 0 ]; then
  request=$(base64 -w 0)
else
  request=$(printf '%s' "$1" | base64 -w 0)
fi
printf 'CALL %s\n' "$request" > request
IFS=' ' read -r status data < reply
printf '%s' "$data" | base64 -d
exit "$status"
FETCH
chmod +x "$logs/fwa-fetch"
# No program or host call can start until checkout is complete.
printf 'PREPARED\n'
IFS= read -r action
[ "$action" = RUN ] || exit 75
# Keep the command's streams separate from proxy traffic. The helper
# submits one web_fetch input at a time and only receives a tool result.
exec 3<> "$logs/request"
(
  status=0
  (cd "$1" && /bin/sh -c "$2") </dev/null >"$logs/out" 2>"$logs/err" || status=$?
  printf 'DONE %s\n' "$status" >&3
) &
pid=$!
while IFS=' ' read -r tag data <&3; do
  case "$tag" in
    CALL) printf 'CALL %s\n' "$data"
          IFS= read -r reply
          printf '%s\n' "$reply" > "$logs/reply" ;;
    DONE) status=$data; break ;;
    *) exit 73 ;;
  esac
done
wait "$pid"
printf 'RESULT\n%s\0' "$status"
for f in "$logs/out" "$logs/err"; do
  [ -f "$f" ] && [ ! -L "$f" ] || exit 71
  n=$(wc -c < "$f")
  printf '%s\0' "$n"
  cat "$f"
done
find . -mindepth 1 -exec /bin/sh -ec '
  for file do
    name=${'$'}{file#./}
    if [ -L "$file" ]; then exit 72
    elif [ -d "$file" ]; then printf "D\000%s\000" "$name"
    elif [ -f "$file" ]; then
      n=$(wc -c < "$file")
      kind=F
      if [ -x "$file" ]; then kind=X; fi
      if [ "$n" -ge ${PIECE} ] && command -v sha256sum >/dev/null; then
        sum=$({ printf "%s\000" "$name"; cat "$file"; } | sha256sum)
        digest=${'$'}{sum%% *}
        if [ -f "$FWA_PIPE/seen-$digest" ]; then
          printf "R\000%s\000%s\000%s\000" "$kind" "$name" "$digest"
          continue
        fi
        if [ "$n" -ge ${MIN_FILE} ] && [ -f "$FWA_PIPE/has-base" ]; then
          sum=$(sha256sum < "$file")
          raw=${'$'}{sum%% *}
          if [ -f "$FWA_PIPE/blob-$raw" ]; then
            printf "L\000%s\000%s\000%s\000%s\000" "$kind" "$name" "$n" "$raw"
            continue
          fi
        fi
        ${emitBlocks}
      fi
      printf "%s\000%s\000%s\000" "$kind" "$name" "$n"
      cat "$file"
    else exit 72
    fi
  done
' sh {} +
printf 'END\0'`;

class CacheUnavailable extends Error {}

function launch(image: string, request: ExecRequest, command: string, snapshot: Awaited<ReturnType<typeof checkout>>,
  spool: ReturnType<typeof resultSpool>, signal: AbortSignal, cache: CacheLease | undefined, dispatch: () => void,
  fetchTool: (args: string, done: (reply: HostCallResult) => void) => void): Promise<void> {
  const name = 'fwa-' + randomUUID();
  const { wallMs, memoryBytes } = request.limits;
  const args = [...runArgs(name, memoryBytes, '/workspace'),
    ...(cache ? ['--volumes-from=' + cache.name + ':ro'] : []),
    '--tmpfs=/tmp:rw,nosuid,nodev,exec,size=64m,mode=1777',
    '--workdir=/workspace', '--entrypoint=timeout', image, '-k', '2', String(Math.ceil(wallMs / 1000) + 2),
    '/bin/sh', '-c', bridge, 'fwa', request.cwd, command, cache ? 'cache' : 'stream', String(cache?.files.size ?? 0)];
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn('docker', args, { env: clientEnv(), stdio: 'pipe' });
    let closed = false;
    let initializing = false;
    let ready = false;
    let dispatched = false;
    let size = 0;
    let diagnostic = '';
    let failure: Error | undefined;
    const stop = () => {
      if (closed) return;
      child.kill('SIGKILL');
      // Stop only this run. The independent timeout inside the container
      // bounds its lifetime even if the agent or the Docker client dies.
      execFile('docker', ['rm', '-fv', name], { env: clientEnv(), timeout: 5000 }, () => {});
    };
    signal.addEventListener('abort', stop, { once: true });
    child.on('error', error => { failure = error; });
    let header = '';
    let finished = false;
    let pending = false;
    let sending: Promise<void> | undefined;
    const fail = (error: unknown) => {
      if (failure || signal.aborted) return;
      failure = error instanceof Error ? error : new Error('invalid Docker request');
      stop();
    };
    // The bridge may reject a slot before we finish streaming the rest
    // of the tree. Treat a broken pipe as a miss only during setup.
    const pipeFailure = (error: Error) => cache && !dispatched ? new CacheUnavailable() : error;
    child.stdin.on('error', error => fail(pipeFailure(error)));
    const write = (chunk: string | Uint8Array) => new Promise<void>((done, failed) => {
      child.stdin.write(chunk, error => error ? failed(pipeFailure(error)) : done());
    });
    child.stdout.on('data', (chunk: Buffer) => {
      if (failure || signal.aborted) return;
      try {
        size += chunk.length;
        if (size > MAX_TRANSFER) throw new Error('Docker response exceeds transfer limit');
        if (finished) { spool.append(chunk); return; }
        const end = chunk.indexOf(10);
        header += chunk.subarray(0, end < 0 ? chunk.length : end).toString('latin1');
        if (header.length > 1024 * 1024) throw new Error('Docker request exceeds transfer limit');
        if (end < 0) return;
        if (pending) throw new Error('overlapping Docker requests');
        if (!ready) {
          if (end + 1 !== chunk.length) throw new Error('invalid Docker volume setup reply');
          if (header === 'INIT' && !initializing) {
            initializing = true;
            header = '';
            void initializeVolume(name, signal, '/workspace').then(() => write('CHECK\n')).catch(fail);
            return;
          }
          if (header !== 'READY') throw new Error('Docker volume setup failed');
          header = '';
          pending = true;
          ready = true;
          sending = snapshot.send(write, cache?.files).then(() => { pending = false; }, fail);
          return;
        }
        if (!dispatched) {
          if (header !== 'PREPARED' || end + 1 !== chunk.length) throw new Error('incomplete Docker checkout');
          header = '';
          dispatch();
          dispatched = true;
          child.stdin.write('RUN\n');
          return;
        }
        if (header === 'RESULT') {
          finished = true;
          child.stdin.end();
          spool.append(chunk.subarray(end + 1));
          return;
        }
        if (end + 1 !== chunk.length || !/^CALL [A-Za-z0-9+/]*={0,2}$/.test(header)) throw new Error('invalid Docker request');
        const args = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(header.slice(5), 'base64'));
        header = '';
        pending = true;
        fetchTool(args, reply => {
          pending = false;
          if (signal.aborted || failure) return;
          const ok = reply.kind === 'Returned';
          const bytes = ok || reply.kind === 'Failed' ? reply.content.bytes : Buffer.from('web_fetch denied or outcome unknown');
          child.stdin.write((ok ? '0 ' : '1 ') + Buffer.from(bytes).toString('base64') + '\n');
        });
      } catch (error) {
        fail(error);
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (diagnostic.length < 2048) diagnostic += chunk.toString('utf8').slice(0, 2048);
    });
    child.once('close', async code => {
      closed = true;
      signal.removeEventListener('abort', stop);
      // A stale slot can fail while records are still in flight. Settle
      // the first sender before using the same snapshot for a plain copy.
      await sending;
      if (signal.aborted) reject(new Error('Docker command stopped'));
      else if (cache && !dispatched && (failure instanceof CacheUnavailable || code === 76 ||
          (!ready && (code === 125 || code === 1)))) reject(new CacheUnavailable());
      else if (code !== 0 || failure) reject(new Error(`Docker environment failed (${code}): ${diagnostic || failure?.message || 'check image tools, limits and unsupported files'}`));
      else if (!finished) reject(new Error('missing Docker response'));
      else resolve();
    });
  });
}

function ended(end: ProcessEnd): ProcessResult {
  return { end, stdout: new Uint8Array(), stderr: new Uint8Array(), value: none, changes: [] };
}

export function dockerShell(image: string, root: WorkspacePath, store: Store, directory: string): ShellEnvironment {
  if (root !== '/workspace') throw new Error('Docker environments require workingDirectory /workspace');
  const runs = new Map<string, AbortController>();
  const calls = new Map<string, { index: number; reply: (result: HostCallResult) => void }>();
  const checkoutCache = new CheckoutCache();
  let queue = Promise.resolve();
  return {
    answer(execution, index, result) {
      if (!runs.has(execution)) return false;
      const call = calls.get(execution);
      if (call && call.index === index) {
        calls.delete(execution);
        call.reply(result);
      }
      return true;
    },
    cancel: id => runs.get(id)?.abort(),
    stop: () => { for (const controller of runs.values()) controller.abort(); return checkoutCache.close(); },
    async run(client, request, onHostCall, watch) {
      const { execution, program, limits } = request;
      const key = 'docker-run:' + execution;
      if (store.getValue(key).kind === 'Some' || runs.has(execution)) {
        return ended({ kind: 'Killed', detail: 'previous Docker result unknown after restart, inspect the workspace before retrying' });
      }
      const controller = new AbortController();
      const { signal } = controller;
      runs.set(execution, controller);
      const previous = queue;
      let release = () => {};
      queue = new Promise<void>(resolve => { release = resolve; });
      let spool: ReturnType<typeof resultSpool> | undefined;
      let timedOut = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await previous;
        signal.throwIfAborted();
        if (program.kind !== 'Shell' || !WorkspacePath.within(request.cwd, root)) throw new Error('invalid Docker shell request');
        watch?.started();
        const start = performance.now();
        timer = setTimeout(() => { timedOut = true; controller.abort(); }, limits.wallMs);
        const snapshot = await checkout(client, request, root, signal);
        signal.throwIfAborted();
        let cache = await checkoutCache.prepare(image, snapshot, limits.memoryBytes, signal);
        signal.throwIfAborted();
        // D37 can replay the same execution. Record dispatch before RUN,
        // never retry a command that might have started.
        const dispatch = () => store.setValue(key, 'dispatched');
        let next = 0;
        const response = spool = resultSpool(directory);
        const startContainer = () => launch(image, request, program.command, snapshot, response, signal, cache, dispatch, (args, reply) => {
          if (next >= limits.hostCalls) throw new Error('Docker host call limit exceeded');
          const index = next++;
          calls.set(execution, { index, reply });
          onHostCall({ index, tool: 'web_fetch', args: jsonPayload(args) });
        });
        try {
          await startContainer();
        } catch (error) {
          // After a lost client we cannot be sure the old mount has
          // detached. Never write to a volume that might still be visible.
          await checkoutCache.close();
          if (!(error instanceof CacheUnavailable)) throw error;
          cache = undefined;
          await startContainer();
        }
        const result = unpack(spool, root, limits.outputBytes, snapshot.visible);
        if (transfer.hasSubscribers) {
          let reusedBytes = 0;
          for (const file of result.files.values()) {
            if (file?.kind === 'Reuse' || file?.kind === 'Copy') reusedBytes += file.size;
            if (file?.kind === 'Ranges') reusedBytes += file.reused;
          }
          transfer.publish({ responseBytes: spool.length, reusedBytes, cachedBytes: cache?.savedBytes ?? 0 });
        }
        const edits = editsFor(request, snapshot.visible, result.files, result.executables);
        signal.throwIfAborted();
        if (performance.now() - start >= limits.wallMs) return ended({ kind: 'LimitExceeded', limit: 'Time' });
        const reply = await publish(client, request, root, snapshot, spool, result, edits, signal);
        if (reply.kind === 'FsFailed') throw new Error(reply.error.kind === 'MergeConflict'
          ? 'workspace changed during Docker command, changes discarded, review the files before retrying'
          : describeFsError(reply.error));
        if (reply.kind !== 'Patched') throw new Error('unexpected Docker commit reply');
        if (cache) await checkoutCache.refresh(root, reply.changes, result.files, spool, signal);
        return { end: { kind: 'Exited', code: result.code }, stdout: result.stdout, stderr: result.stderr, value: none, changes: reply.changes };
      } catch (error) {
        if (error instanceof OutputLimit) return ended({ kind: 'LimitExceeded', limit: 'Output' });
        return ended(timedOut ? { kind: 'LimitExceeded', limit: 'Time' } : { kind: 'Killed', detail:
          signal.aborted ? 'Docker command stopped' : error instanceof Error ? error.message : 'Docker command failed' });
      } finally {
        checkoutCache.idle();
        clearTimeout(timer);
        calls.delete(execution);
        runs.delete(execution);
        release();
        spool?.close();
      }
    },
  };
}
