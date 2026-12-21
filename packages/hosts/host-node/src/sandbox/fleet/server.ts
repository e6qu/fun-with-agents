import { createServer } from 'node:http';
import type { Socket } from 'node:net';
import { acceptWebSocket } from '../../websocket/websocket.ts';
import { MAX_FRAME } from './replica.ts';
import { worker } from './worker.ts';

export function checkToken(token: string | undefined): string {
  if (!token || !/^[A-Za-z0-9._~+/=-]{32,256}$/.test(token)) throw new Error('FWA_SANDBOX_TOKEN needs 32 to 256 token characters');
  return token;
}

export function workerServer(token: string, capacity: number) {
  checkToken(token);
  if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > 1024) throw new Error('invalid worker capacity');
  const sockets = new Set<Socket>();
  const sessions = new Set<Socket>();
  let draining = false;
  let stopped = false;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const ready = () => !draining && sessions.size < capacity;
  const server = createServer((request, response) => {
    const status = request.url === '/health' ? 200 : request.url === '/ready' ? (ready() ? 200 : 503) : 404;
    response.writeHead(status, { 'Cache-Control': 'no-store' }).end();
  });

  function shutdown() {
    if (stopped) return;
    stopped = true;
    draining = true;
    clearTimeout(deadline);
    server.close();
    // Include incomplete HTTP requests and upgraded sockets, which are
    // outside server.closeAllConnections() once the upgrade starts.
    for (const socket of sockets) socket.destroy();
  }

  function drain(ms: number) {
    if (draining) return;
    draining = true;
    if (ms === 0 || !sessions.size) return shutdown();
    deadline = setTimeout(shutdown, ms);
  }

  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.once('close', () => {
      sockets.delete(socket);
      if (sessions.delete(socket) && draining && !sessions.size) shutdown();
    });
  });
  server.on('upgrade', (request, socket: Socket, head) => {
    socket.on('error', () => socket.destroy());
    if (request.url !== '/realm' || request.headers.origin) return void socket.destroy();
    if (!ready()) {
      socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      socket.destroySoon();
      return;
    }
    acceptWebSocket(request, socket, head, {
      maxMessageBytes: MAX_FRAME,
      open: connection => {
        sessions.add(socket);
        return worker({
          send: connection.send,
          close: () => connection.close(1000, ''),
        }, token);
      },
    });
    // Rejected upgrades never enter open() and have no close-handshake timer.
    if (!sessions.has(socket)) socket.destroySoon();
  });
  return { server, drain, shutdown };
}
