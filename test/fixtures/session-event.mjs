// One session event raised as sumo's chat raises it — `handleEvent`, in process — in the home the environment names:
// the event's name as the argument, its payload as JSON on stdin, what the handler hands back on stdout.
import { readFileSync } from 'node:fs';
import { openDb } from '../../src/db.mjs';
import { handleEvent } from '../../src/hooks.mjs';

const db = openDb();
try {
  process.stdout.write(handleEvent(db, process.argv[2], JSON.parse(readFileSync(0, 'utf8'))));
} finally {
  db.close();
}
