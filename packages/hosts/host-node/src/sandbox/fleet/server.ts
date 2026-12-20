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
  const connections = new Set<Socket>();
  const server = createServer((request, response) => {
    response.writeHead(request.url === '/health' ? 200 : 404).end();
  });
  server.on('upgrade', (request, socket: Socket, head) => {
    socket.on('error', () => socket.destroy());
    if (request.url !== '/realm' || request.headers.origin) return void socket.destroy();
    if (connections.size >= capacity) return void socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
    connections.add(socket);
    socket.once('close', () => connections.delete(socket));
    acceptWebSocket(request, socket, head, {
      maxMessageBytes: MAX_FRAME,
      open: connection => worker({
        send: connection.send,
        close() {
          connections.delete(socket);
          connection.close(1000, '');
        },
      }, token),
    });
  });
  return {
    server,
    shutdown() {
      server.close();
      for (const socket of connections) socket.destroy();
    },
  };
}
