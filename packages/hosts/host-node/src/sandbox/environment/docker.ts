// Operator-selected Linux image. Docker only receives an image ID, fixed
// resource settings, the shell command and an in-memory project copy.
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import process from 'node:process';
import { promisify } from 'node:util';
import { WorkspacePath, describeFsError, jsonPayload, none } from '@fwa/core';
import type { ExecRequest, HostCallResult, ProcessEnd } from '@fwa/core';
import type { ProcessResult, Store } from '@fwa/ports';
import type { ShellEnvironment } from '@fwa/runtime';
import { checkout, editsFor, MAX_TRANSFER, unpack } from './tree.ts';

function clientEnv() {
  const { PATH, HOME, DOCKER_HOST, DOCKER_CONTEXT, DOCKER_CONFIG, XDG_RUNTIME_DIR } = process.env;
  return { PATH, HOME, DOCKER_HOST, DOCKER_CONTEXT, DOCKER_CONFIG, XDG_RUNTIME_DIR };
}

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

// The script is constant. File names and data arrive on stdin, the command
// as one argument to the container shell. Preserve trailing newlines in names.
// Refuse links and special files. No output is extracted onto the host.
const bridge = String.raw`set -eu
cd /workspace
while IFS=' ' read -r kind encoded data; do
  [ "$kind" != END ] || break
  name=$(printf '%s' "$encoded" | base64 -d && printf .)
  name="./${'$'}{name%.}"
  case "$kind" in
    D) mkdir "$name" ;;
    F|X) printf '%s' "$data" | base64 -d > "$name"
         if [ "$kind" = X ]; then chmod +x "$name"; fi ;;
    *) exit 70 ;;
  esac
done
[ "$kind" = END ]
logs=$(mktemp -d /tmp/fwa.XXXXXXXX)
export FWA_PIPE="$logs"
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
      printf "%s\000%s\000%s\000" "$kind" "$name" "$n"
      cat "$file"
    else exit 72
    fi
  done
' sh {} +
printf 'END\0'`;

function launch(image: string, request: ExecRequest, command: string, input: string, signal: AbortSignal,
  fetchTool: (args: string, done: (reply: HostCallResult) => void) => void): Promise<Buffer> {
  const name = 'fwa-' + randomUUID();
  const { wallMs, memoryBytes } = request.limits;
  if (memoryBytes < 6 * 1024 * 1024) throw new Error('Docker requires at least 6 MiB of program memory');
  // Docker CLI proxy defaults can include credentials. Explicit empty
  // values override both upper and lower case configuration defaults.
  const proxy = ['HTTP_PROXY', 'HTTPS_PROXY', 'FTP_PROXY', 'NO_PROXY', 'ALL_PROXY']
    .flatMap(key => ['--env=' + key + '=', '--env=' + key.toLowerCase() + '=']);
  const args = ['run', '--name', name, '--rm', '-i', '--pull=never', '--network=none', '--no-healthcheck', '--read-only',
    '--user=65534:65534', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--pids-limit=128',
    '--memory=' + memoryBytes, '--memory-swap=' + memoryBytes, '--cpus=1', '--env=HOME=/tmp', ...proxy,
    '--tmpfs=/workspace:rw,nosuid,nodev,exec,size=128m,mode=1777', '--tmpfs=/tmp:rw,nosuid,nodev,exec,size=64m,mode=1777',
    '--workdir=/workspace', '--entrypoint=timeout', image, '-k', '2', String(Math.ceil(wallMs / 1000) + 2),
    '/bin/sh', '-c', bridge, 'fwa', request.cwd, command];
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn('docker', args, { env: clientEnv(), stdio: 'pipe' });
    const data: Buffer[] = [];
    let size = 0;
    let diagnostic = '';
    let failure: Error | undefined;
    const stop = () => {
      child.kill('SIGKILL');
      // Stop only this run. The independent timeout inside the container
      // bounds its lifetime even if the agent or the Docker client dies.
      execFile('docker', ['rm', '-f', name], { env: clientEnv(), timeout: 5000 }, () => {});
    };
    signal.addEventListener('abort', stop, { once: true });
    child.on('error', error => { failure = error; });
    child.stdin.on('error', error => { failure = error; });
    let header = '';
    let finished = false;
    let pending = false;
    child.stdout.on('data', (chunk: Buffer) => {
      if (failure || signal.aborted) return;
      try {
        size += chunk.length;
        if (size > MAX_TRANSFER) throw new Error('Docker response exceeds transfer limit');
        if (finished) { data.push(chunk); return; }
        const end = chunk.indexOf(10);
        header += chunk.subarray(0, end < 0 ? chunk.length : end).toString('latin1');
        if (header.length > 1024 * 1024) throw new Error('Docker request exceeds transfer limit');
        if (end < 0) return;
        if (pending) throw new Error('overlapping Docker requests');
        if (header === 'RESULT') {
          finished = true;
          child.stdin.end();
          data.push(chunk.subarray(end + 1));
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
        failure = error instanceof Error ? error : new Error('invalid Docker request');
        stop();
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (diagnostic.length < 2048) diagnostic += chunk.toString('utf8').slice(0, 2048);
    });
    child.once('close', code => {
      signal.removeEventListener('abort', stop);
      if (signal.aborted) reject(new Error('Docker command stopped'));
      else if (code !== 0 || failure) reject(new Error(`Docker environment failed (${code}): ${diagnostic || failure?.message || 'check image tools, limits and unsupported files'}`));
      else resolve(Buffer.concat(data));
    });
    child.stdin.write(input);
  });
}

function ended(end: ProcessEnd): ProcessResult {
  return { end, stdout: new Uint8Array(), stderr: new Uint8Array(), value: none, changes: [] };
}

export function dockerShell(image: string, root: WorkspacePath, store: Store): ShellEnvironment {
  if (root !== '/workspace') throw new Error('Docker environments require workingDirectory /workspace');
  const runs = new Map<string, AbortController>();
  const calls = new Map<string, { index: number; reply: (result: HostCallResult) => void }>();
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
    stop: () => { for (const controller of runs.values()) controller.abort(); },
    async run(client, request, onHostCall, watch) {
      const { execution, program, limits, layer } = request;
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
        // D37 can replay the same execution. Native commands may append or
        // compute nondeterministic results. Never launch them twice.
        store.setValue(key, 'dispatched');
        let next = 0;
        const result = unpack(await launch(image, request, program.command, snapshot.input, signal, (args, reply) => {
          if (next >= limits.hostCalls) throw new Error('Docker host call limit exceeded');
          const index = next++;
          calls.set(execution, { index, reply });
          onHostCall({ index, tool: 'web_fetch', args: jsonPayload(args) });
        }), root);
        if (result.stdout.length + result.stderr.length > limits.outputBytes) return ended({ kind: 'LimitExceeded', limit: 'Output' });
        const edits = editsFor(request, snapshot.visible, result.files, result.executables);
        signal.throwIfAborted();
        if (performance.now() - start >= limits.wallMs) return ended({ kind: 'LimitExceeded', limit: 'Time' });
        const reply = await client.applyEnvironment(layer, root, snapshot.before, edits, [...result.executables]);
        if (reply.kind === 'FsFailed') throw new Error(reply.error.kind === 'MergeConflict'
          ? 'workspace changed during Docker command, changes discarded, review the files before retrying'
          : describeFsError(reply.error));
        if (reply.kind !== 'Patched') throw new Error('unexpected Docker commit reply');
        return { end: { kind: 'Exited', code: result.code }, stdout: result.stdout, stderr: result.stderr, value: none, changes: reply.changes };
      } catch (error) {
        return ended(timedOut ? { kind: 'LimitExceeded', limit: 'Time' } : { kind: 'Killed', detail:
          signal.aborted ? 'Docker command stopped' : error instanceof Error ? error.message : 'Docker command failed' });
      } finally {
        clearTimeout(timer);
        calls.delete(execution);
        runs.delete(execution);
        release();
      }
    },
  };
}
