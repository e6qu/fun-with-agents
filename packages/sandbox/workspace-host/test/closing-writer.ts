// Reproduce a final connection that still owns SQLite's exclusive lock
// when the replacement starts. Only the first insert is durable.
import { DatabaseSync } from 'node:sqlite';

const file = process.argv[2];
if (!file) throw new Error('missing workspace file');
const db = new DatabaseSync(file);
db.exec('PRAGMA locking_mode = EXCLUSIVE; PRAGMA journal_mode = WAL; CREATE TABLE t(v INTEGER);');
db.exec('INSERT INTO t VALUES (1); BEGIN EXCLUSIVE; INSERT INTO t VALUES (2)');
process.stdout.write('L');
setTimeout(() => db.close(), 300);
