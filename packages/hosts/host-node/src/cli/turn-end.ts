// The notice `chat` gives when a turn ends (30.3), as the configuration says:
// none, the terminal's bell, or a command of the host's, such as one that
// shows a desktop notification. The command is the user's own, from their
// configuration; the model has no part in choosing or running it.

import { spawn } from 'node:child_process';
import type { Observer, TurnEndNotice } from '@fwa/runtime';

/** The terminal's bell: one BEL character, which a terminal turns into a sound or a flash. */
export const BELL = '\u0007';

/**
 * Gives the notice. A command is started with the summary as its last
 * argument and not waited for: a slow or broken notifier never holds up the
 * chat. That it could not be started, or failed, is logged as a warning on
 * `log` (design 31), which standard error shows.
 */
export function noticeTurnEnd(notice: TurnEndNotice, summary: string, terminal: (text: string) => void, log: Observer): void {
  switch (notice.kind) {
    case 'None':
      return;
    case 'Bell':
      terminal(BELL);
      return;
    case 'Command': {
      const [command, ...args] = notice.argv;
      const child = spawn(command, [...args, summary], { stdio: 'ignore', detached: false, shell: false });
      child.once('error', (cause) => log.warn(`the turn-end command ${command} could not be started: ${cause.message}`));
      child.once('exit', (code, signal) => {
        if (code !== null && code !== 0) log.warn(`the turn-end command ${command} failed with exit code ${code}`);
        else if (signal !== null) log.warn(`the turn-end command ${command} was ended by ${signal}`);
      });
      child.unref();
      return;
    }
  }
}
