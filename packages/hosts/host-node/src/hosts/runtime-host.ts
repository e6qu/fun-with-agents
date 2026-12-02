// What differs between the two runtimes this package runs on (P3): how the
// workspace realm is started so that it is confined as section 11 requires,
// and how another program is run. Each runtime has exactly one implementation
// (principle 2), and the entry point that was started says which one is used:
// `cli.ts` and `realm-node.ts` on Node, `cli-deno.ts` and `realm-deno.ts` on
// Deno. Nothing below an entry point asks which runtime it is running on.

import type { Option } from '@fwa/core';
import type { RealmOptions } from '../realm/realm-options.ts';

export interface RuntimeHost {
  /** The host's name in the agent's identity (section 16). */
  readonly name: 'node' | 'deno';
  /** The runtime's own binary. The realm runs on the same one as the agent. */
  readonly binary: string;
  /** The realm's entry module for this runtime. */
  readonly realmModule: string;
  /**
   * The runtime's arguments that confine a process to what the realm may do
   * (section 11): no network, no child processes, no native code, and files
   * only where the realm's database and the executors' binaries are. The
   * module to run and its own arguments follow them.
   */
  readonly confinement: (realm: RealmOptions) => readonly string[];
  /** The realm's whole environment. No secret is ever in it (section 11). */
  readonly environment: (realm: RealmOptions) => { readonly [name: string]: string };
  /** The commit checked out at `repository` (section 16), or nothing when there is none to be read. */
  readonly commit: (repository: string) => Option<string>;
  /**
   * How a named sandbox's process is started on this runtime (section 28):
   * the program, its arguments and its whole environment, which holds no
   * secret. It starts the sandbox's realm confined as `confinement` says.
   * `signals` is the directory the process writes its signals to (31), which
   * a runtime with permissions must let it write.
   */
  readonly sandboxProcess: (sandboxes: string, name: string, signals: string) => StartedProgram;
}

export interface StartedProgram {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: { readonly [name: string]: string };
}
