import { execFile } from 'node:child_process';
import process from 'node:process';
import { promisify } from 'node:util';

export function clientEnv() {
  const { PATH, HOME, DOCKER_HOST, DOCKER_CONTEXT, DOCKER_CONFIG, XDG_RUNTIME_DIR } = process.env;
  return { PATH, HOME, DOCKER_HOST, DOCKER_CONTEXT, DOCKER_CONFIG, XDG_RUNTIME_DIR };
}

// On Linux the new volume can be owned by root. Only its owner can
// change the mode with all capabilities dropped. Run this fixed command
// before sending any files, while the unprivileged bridge waits for CHECK.
export async function initializeVolume(name: string, signal: AbortSignal, path: '/workspace' | '/fwa-base'): Promise<void> {
  await promisify(execFile)('docker', ['exec', '--user=0:0', name, 'chmod', '1777', path],
    { signal, timeout: 5000, env: clientEnv() });
}

export function runArgs(name: string, memoryBytes: number, path: '/workspace' | '/fwa-base') {
  if (memoryBytes < 6 * 1024 * 1024) throw new Error('Docker requires at least 6 MiB of program memory');
  // Docker CLI proxy defaults can include credentials. Explicit empty
  // values override both upper and lower case configuration defaults.
  const proxy = ['HTTP_PROXY', 'HTTPS_PROXY', 'FTP_PROXY', 'NO_PROXY', 'ALL_PROXY']
    .flatMap(key => ['--env=' + key + '=', '--env=' + key.toLowerCase() + '=']);
  return ['run', '--name', name, '--rm', '-i', '--pull=never', '--network=none', '--no-healthcheck', '--read-only',
    '--user=65534:65534', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--pids-limit=128',
    '--memory=' + memoryBytes, '--memory-swap=' + memoryBytes, '--cpus=1', '--env=HOME=/tmp', ...proxy,
    '--mount=type=volume,destination=' + path + ',volume-nocopy', '--log-driver=none', '--ulimit=fsize=268435456:268435456'];
}

// BusyBox head may read beyond the requested length on pipes.
export const readFileScript = String.raw`read_file() {
  data=$1
  name=$2
  blocks=$((data / 65536))
  tail=$((data % 65536))
  {
    # Drain dirty pages periodically, even under a small memory limit.
    while [ "$blocks" -ge 64 ]; do
      dd bs=65536 count=64 iflag=fullblock conv=fsync status=none
      blocks=$((blocks - 64))
    done
    if [ "$blocks" -gt 0 ]; then dd bs=65536 count="$blocks" iflag=fullblock status=none; fi
    if [ "$tail" -gt 0 ]; then dd bs="$tail" count=1 iflag=fullblock status=none; fi
  } > "$name"
  [ "$(wc -c < "$name")" -eq "$data" ]
}`;
