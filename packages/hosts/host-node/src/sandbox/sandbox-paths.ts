// Where a named sandbox keeps what it has (section 28). A module of its own,
// with nothing else in it, because the runtime hosts need these paths and a
// session with a sandbox of its own should not load the rest.

import { join } from 'node:path';
import process from 'node:process';

// sockaddr_un.sun_path includes the terminating byte. Check before connecting
// as well as creating, since an existing directory can have been moved.
const SOCKET_PATH_LIMIT = process.platform === 'darwin' ? 103 : 107;

export interface SandboxPaths {
  readonly directory: string;
  /** The sandbox process's own records: the sandbox's id and settings, its working tree, its members, its notices. */
  readonly records: string;
  readonly socket: string;
  /** Held by the sandbox's process for as long as it lives, so that two cannot serve one sandbox. */
  readonly lock: string;
  /** The realm's database. Its directory is the only one the realm may write. */
  readonly database: string;
  /** What the sandbox process and its realm write to standard error. */
  readonly log: string;
}

export function sandboxPaths(sandboxes: string, name: string): SandboxPaths {
  const directory = join(sandboxes, name);
  const socket = join(directory, 'socket');
  const socketBytes = new TextEncoder().encode(socket).length;
  if (socketBytes > SOCKET_PATH_LIMIT) {
    throw new Error(`the socket of this sandbox would be ${socket}, ${socketBytes} bytes long, and the platform allows ${SOCKET_PATH_LIMIT}: put the sandboxes in a directory with a shorter path`);
  }
  return {
    directory,
    records: join(directory, 'sandbox.sqlite'),
    socket,
    lock: join(directory, 'process.lock'),
    database: join(directory, 'workspace', 'workspace.sqlite'),
    log: join(directory, 'sandbox.log'),
  };
}

/** How a command that needs the sandbox's process to run is told to start it. */
export function startAdvice(sandboxes: string, name: string): string {
  return `start it with: fwa sandbox start ${name} --sandboxes ${sandboxes}`;
}
