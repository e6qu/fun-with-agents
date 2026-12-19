import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** Simulate four crashes at the current log position. Next open crosses the example's recovery limit. */
export function exhaustRecovery(directory: string): void {
  const db = new DatabaseSync(join(directory, 'session.sqlite'));
  try {
    const changed = db.prepare("UPDATE kv SET value = (SELECT max(seq) FROM events WHERE actor = 'main') || ':4' WHERE key = 'recovery:main'").run();
    if (changed.changes !== 1) throw new Error('expected a recovery counter for the main agent');
  } finally {
    db.close();
  }
}
