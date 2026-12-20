import { spawn } from 'node:child_process';
import process from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseJson } from '@fwa/codec';
import { realmMessage } from '@fwa/ports';
import type { RealmMessageBody, RealmRequest, RealmRequestBody } from '@fwa/ports';
import type { StartRealm } from '@fwa/runtime';
import { onLines } from '../../realm/lines.ts';
import { sandboxSettings } from '../sandbox-protocol.ts';
import type { SandboxSettings } from '../pure/sandbox-rules.ts';
import type { Channel } from './worker.ts';
import { MAX_FRAME, Replica } from './replica.ts';
import { checkToken } from './server.ts';

export interface Transport {
  connect(receive: (line: string) => void, ended: () => void): Channel;
}

export function sshArgs(alias: string): string[] {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,252}$/.test(alias)) throw new Error('use ssh:// followed by an SSH config alias');
  return ['-T', '-oBatchMode=yes', '-oStrictHostKeyChecking=yes', '-oClearAllForwardings=yes',
    '-oForwardAgent=no', '-oForwardX11=no', '-oConnectTimeout=15', '--', alias, 'fwa-sandbox-worker'];
}

export function stdioTransport(command: string, args: string[], env: NodeJS.ProcessEnv): Transport {
  return {
    connect(receive, ended) {
      const child = spawn(command, args, { env, stdio: ['pipe', 'pipe', 'ignore'] });
      child.on('error', ended);
      child.on('close', ended);
      child.stdin.on('error', ended);
      child.stdout.on('error', ended);
      onLines(child.stdout, receive, ended);
      const pipe: Channel = {
        send: line => new Promise<void>((resolve, reject) => {
          child.stdin.write(line + '\n', error => error ? reject(error) : resolve());
        }),
        close: () => { child.stdin.end(); child.kill(); },
      };
      void pipe.send('FWA1 ').catch(ended);
      return pipe;
    },
  };
}

export function transport(address: string, token?: string): Transport {
  if (address.startsWith('ssh://')) {
    const args = sshArgs(address.slice(6));
    const { HOME, PATH, SSH_AUTH_SOCK } = process.env;
    return stdioTransport('/usr/bin/ssh', args, { HOME, PATH, SSH_AUTH_SOCK });
  }
  let url: URL;
  try { url = new URL(address); } catch { throw new Error('invalid FWA_SANDBOX_URL'); }
  const loopback = url.hostname === '127.0.0.1' || url.hostname === '[::1]';
  if (!(url.protocol === 'wss:' || (loopback && url.protocol === 'ws:')) ||
      url.username || url.password || url.search || url.hash || url.pathname !== '/realm') {
    throw new Error('use wss://host/realm or ssh://alias for FWA_SANDBOX_URL');
  }
  const key = checkToken(token);
  return {
    connect(receive, ended) {
      let socket: WebSocket;
      let retry: ReturnType<typeof setTimeout> | undefined;
      let closing = false;
      function dial(attempt: number) {
        socket = new WebSocket(url);
        let opened = false;
        let failed = false;
        const lost = () => {
          if (failed || closing) return;
          failed = true;
          // An ingress can route to a draining or full replica. Retry only
          // a failed upgrade, before any credentials or work have been sent.
          if (!opened && attempt < 2) retry = setTimeout(() => dial(attempt + 1), 250 * (attempt + 1));
          else ended();
        };
        socket.onopen = () => {
          opened = true;
          socket.send('FWA1 ' + key);
        };
        socket.onmessage = event => typeof event.data === 'string' ? receive(event.data) : ended();
        socket.onerror = lost;
        socket.onclose = lost;
      }
      dial(0);
      return {
        async send(text) {
          while (socket.bufferedAmount > 2 * 1024 * 1024 && socket.readyState === WebSocket.OPEN) await sleep(5);
          if (socket.readyState !== WebSocket.OPEN) throw new Error('sandbox transport closed');
          socket.send(text);
        },
        close() { closing = true; clearTimeout(retry); socket.close(); },
      };
    },
  };
}

// Validate correlation before publishing a candidate image. Only Exec can
// send intermediate notices before the final answer.
const expected: Record<RealmRequestBody['kind'], RealmMessageBody['kind']> = {
  Fs: 'FsDone', SharedTree: 'SharedTreeDone', Exec: 'ProcessDone', HostReturn: 'Done', Kill: 'Done',
  InstallWheel: 'WheelDone', Git: 'GitDone', Npm: 'NpmDone', StageMounts: 'Done', StageFiles: 'Done',
  CommitMounts: 'Done', MountOverlays: 'Overlays',
};

export function remoteStarter(connection: Transport, file: string, settings: SandboxSettings, existing: boolean): StartRealm {
  let required = existing;
  return events => {
    const replica = new Replica(file, required);
    let channel: Channel;
    let closed = false;
    let authenticated = false;
    let ready = false;
    let uploaded = false;
    const outstanding = new Map<number, RealmRequestBody['kind']>();
    let pending = Promise.resolve();
    const startup = setTimeout(() => finish('timeout opening remote sandbox'), 120_000);
    const lost = setTimeout(() => finish('remote sandbox stopped responding'), 75_000);
    const ping = setInterval(() => {
      if (authenticated) void channel.send('?').catch(disconnected);
    }, 20_000);

    function finish(reason: string) {
      if (closed) return;
      closed = true;
      clearTimeout(startup);
      clearTimeout(lost);
      clearInterval(ping);
      // A broken transport must not strand the transaction or the capacity slot.
      try { channel?.close(); } catch { reason = 'remote transport close failed'; }
      try { replica.close(); } finally { events.ended(reason); }
    }
    function disconnected() {
      finish(ready ? 'remote sandbox disconnected' : 'remote sandbox unavailable, full or authentication refused');
    }
    async function upload() {
      await channel.send('S' + sandboxSettings.encode(settings));
      if (closed) return;
      for (const part of replica.restore()) {
        if (closed) return;
        if (part.startsWith('C')) uploaded = true;
        await channel.send(part);
      }
    }
    function receive(line: string) {
      if (closed) return;
      lost.refresh();
      try {
        if (Buffer.byteLength(line) > MAX_FRAME) return finish('oversized worker message');
        if (!authenticated) {
          if (line !== 'A') return disconnected();
          authenticated = true;
          pending = upload().catch(disconnected);
          return;
        }
        if (line === '!') return;
        if (!uploaded) return finish('workspace reply before upload');
        if (line.startsWith('B') || line.startsWith('C')) {
          if (ready && !outstanding.size) return finish('unsolicited workspace update');
          replica.receive(line);
          return;
        }
        if (!line.startsWith('R')) return finish('invalid worker frame');
        const reply = line.slice(1);
        const message = parseJson(realmMessage, reply);
        if (!message.ok) return finish('invalid worker reply');
        const { id, body } = message.value;
        if (!ready) {
          if (id !== 0 || body.kind !== 'Ready') return finish('remote sandbox failed to restore');
          replica.acceptReady(body.database, body.root);
          clearTimeout(startup);
          ready = required = true;
        } else {
          const request = outstanding.get(id);
          const interim = body.kind === 'Started' || body.kind === 'HostCall';
          if (!request || (interim ? request !== 'Exec' : body.kind !== expected[request] && body.kind !== 'Fault')) {
            return finish('unexpected worker reply');
          }
          if (!interim) outstanding.delete(id);
          replica.acceptReply();
        }
        events.line(reply);
      } catch {
        finish('invalid worker frame or workspace commit failed');
      }
    }
    try {
      channel = connection.connect(receive, disconnected);
    } catch (error) {
      finish('remote transport failed');
      throw error;
    }
    const kill = () => finish('remote sandbox closed');
    return {
      kill, leave: kill,
      send(line) {
        if (Buffer.byteLength(line) >= MAX_FRAME) return finish('oversized workspace request');
        pending = pending.then(() => {
          if (closed) return;
          // The local client has already encoded this request. Register only
          // when handing it to the transport, never while it waits in line.
          const request: RealmRequest = JSON.parse(line);
          outstanding.set(request.id, request.body.kind);
          return channel.send('R' + line);
        }).catch(disconnected);
      },
    };
  };
}
