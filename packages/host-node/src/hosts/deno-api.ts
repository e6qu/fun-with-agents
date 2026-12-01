// The parts of Deno's own API this package uses, declared by hand because the
// compiler is set up with Node's types only. Only the Deno host and the Deno
// entry modules call `deno()`; on Node there is no such global and the call
// throws, which is the right outcome for code that took the wrong path.

export type DenoPermissionState = 'granted' | 'denied' | 'prompt';

export type DenoPermission =
  | { readonly name: 'net' }
  | { readonly name: 'run' }
  | { readonly name: 'ffi' }
  | { readonly name: 'env'; readonly variable?: string }
  | { readonly name: 'sys' }
  | { readonly name: 'read'; readonly path?: string }
  | { readonly name: 'write'; readonly path?: string }
  | { readonly name: 'import'; readonly host?: string };

export interface DenoCommandOptions {
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly stdin: 'null' | 'inherit';
  readonly stdout: 'piped' | 'inherit';
  readonly stderr: 'null' | 'inherit';
}

export interface DenoCommand {
  readonly outputSync: () => { readonly success: boolean; readonly stdout: Uint8Array };
  readonly spawn: () => { readonly status: Promise<{ readonly code: number; readonly signal: string | null }>; readonly kill: (signal: 'SIGINT' | 'SIGTERM') => void };
}

export interface DenoApi {
  readonly execPath: () => string;
  /** The environment. `get` throws for a variable this process may not read; it is replaced once, at start (deno-environment.ts). */
  readonly env: { get: (name: string) => string | undefined };
  readonly permissions: { readonly querySync: (permission: DenoPermission) => { readonly state: DenoPermissionState } };
  /** Handles a signal in place of its default action, which would end this process. */
  readonly addSignalListener: (signal: 'SIGINT' | 'SIGTERM', handler: () => void) => void;
  /** Starts a program with this process's environment, which needs no permission to read it. */
  readonly Command: new (program: string, options: DenoCommandOptions) => DenoCommand;
}

declare const Deno: DenoApi;

export function deno(): DenoApi {
  return Deno;
}
