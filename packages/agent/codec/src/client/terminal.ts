// The user's terminals (design 32.5, D58) in the client protocol: what a
// client asks of them, what it is answered, and the log it folds. A terminal
// runs the session's sandbox shell in the main agent's working tree; its
// commands and their ends are kept in a log of their own, as the user's, and
// never reach a model.

import type { ProcessEnd, WorkspacePath } from '@fwa/core';
import { boolean, fields, integer, list, literal, string, tagged } from '../combinators/codec.ts';
import type { Codec } from '../combinators/codec.ts';
import { processEnd, workspacePath } from '../wire/domain.ts';

/** The longest name a terminal may have, in UTF-16 code units. */
export const MAX_TERMINAL_NAME = 64;

/** The longest command a terminal takes, in UTF-16 code units. */
export const MAX_TERMINAL_COMMAND = 16 * 1024;

/** How many terminals may be open at once in one session. */
export const MAX_OPEN_TERMINALS = 16;

/** The most events of the terminals' log one answer holds. An end carries its output, so a page is kept short. */
export const MAX_TERMINAL_PAGE = 100;

/** Whether the session lets the user run commands, and why not when it does not. */
export type TerminalShell = { readonly kind: 'Allowed' } | { readonly kind: 'Refused'; readonly reason: string };

export const terminalShell: Codec<TerminalShell> = tagged<TerminalShell, 'kind'>('kind', { Allowed: {}, Refused: { reason: string } });

/** One variable of a terminal's shell, as it stood when a command ended. */
export interface TerminalVariable {
  readonly name: string;
  readonly value: string;
}

/** What happened in a terminal. Terminals and runs are numbered from 1, in the order they were made. */
export type TerminalEventBody =
  | { readonly kind: 'Opened'; readonly terminal: number; readonly name: string; readonly cwd: WorkspacePath }
  | { readonly kind: 'Renamed'; readonly terminal: number; readonly name: string }
  | { readonly kind: 'Closed'; readonly terminal: number }
  /** Recorded before the command runs, so a record of it is never lost. */
  | { readonly kind: 'Started'; readonly terminal: number; readonly run: number; readonly command: string; readonly cwd: WorkspacePath }
  /**
   * How a command ended, what it wrote, and the directory and variables the
   * terminal has from then on. `stopped` when the user stopped it. Output that
   * is not UTF-8 is shown with replacement characters.
   */
  | {
      readonly kind: 'Ended';
      readonly terminal: number;
      readonly run: number;
      readonly end: ProcessEnd;
      readonly stopped: boolean;
      readonly stdout: string;
      readonly stderr: string;
      readonly cwd: WorkspacePath;
      readonly env: readonly TerminalVariable[];
    };

/** One event of the terminals' log. Every one of them is the user's: nothing else writes this log. */
export interface TerminalEvent {
  readonly seq: number;
  readonly at: number;
  readonly by: 'User';
  readonly body: TerminalEventBody;
}

export const terminalEventBody: Codec<TerminalEventBody> = tagged<TerminalEventBody, 'kind'>('kind', {
  Opened: { terminal: integer, name: string, cwd: workspacePath },
  Renamed: { terminal: integer, name: string },
  Closed: { terminal: integer },
  Started: { terminal: integer, run: integer, command: string, cwd: workspacePath },
  Ended: {
    terminal: integer,
    run: integer,
    end: processEnd,
    stopped: boolean,
    stdout: string,
    stderr: string,
    cwd: workspacePath,
    env: list(fields<TerminalVariable>({ name: string, value: string })),
  },
});

export const terminalEvent: Codec<TerminalEvent> = fields<TerminalEvent>({ seq: integer, at: integer, by: literal('User'), body: terminalEventBody });

/** What a client asks of the terminals. */
export type TerminalRequest =
  /** Whether the shell is allowed, and up to `limit` events of the log from `from`. */
  | { readonly kind: 'Log'; readonly from: number; readonly limit: number }
  | { readonly kind: 'Open'; readonly name: string }
  | { readonly kind: 'Rename'; readonly terminal: number; readonly name: string }
  /** Closes a terminal, stopping its command if one runs. */
  | { readonly kind: 'Close'; readonly terminal: number }
  /** Runs a command in a terminal that runs none. Answered once the command is recorded, not when it ends. */
  | { readonly kind: 'Run'; readonly terminal: number; readonly command: string }
  /** Answered when that run has ended and its end is recorded. */
  | { readonly kind: 'Wait'; readonly terminal: number; readonly run: number }
  /** Ctrl+C: stops the command the terminal runs. */
  | { readonly kind: 'Stop'; readonly terminal: number };

export const terminalRequest: Codec<TerminalRequest> = tagged<TerminalRequest, 'kind'>('kind', {
  Log: { from: integer, limit: integer },
  Open: { name: string },
  Rename: { terminal: integer, name: string },
  Close: { terminal: integer },
  Run: { terminal: integer, command: string },
  Wait: { terminal: integer, run: integer },
  Stop: { terminal: integer },
});

/** The answer to a terminal request, of the kind it asked for. A refusal is the protocol's `ClientError`. */
export type TerminalAnswer =
  | { readonly kind: 'Log'; readonly shell: TerminalShell; readonly events: readonly TerminalEvent[]; readonly end: number }
  | { readonly kind: 'Opened'; readonly terminal: number }
  | { readonly kind: 'Started'; readonly run: number }
  | { readonly kind: 'Ended'; readonly run: number }
  /** A rename or a close is recorded. */
  | { readonly kind: 'Done' }
  /** The stop was sent: the run's end follows. */
  | { readonly kind: 'Stopping' };

export const terminalAnswer: Codec<TerminalAnswer> = tagged<TerminalAnswer, 'kind'>('kind', {
  Log: { shell: terminalShell, events: list(terminalEvent), end: integer },
  Opened: { terminal: integer },
  Started: { run: integer },
  Ended: { run: integer },
  Done: {},
  Stopping: {},
});
