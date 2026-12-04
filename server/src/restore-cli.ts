/**
 * The command an operator runs to put a backup back (#155).
 *
 * The typed half of D-92. The console's button asks for the same thing and lets the server carry it out
 * on its next start; this is for an installation whose console cannot be reached, and for an operator
 * who would rather watch it happen.
 *
 *     docker compose stop server
 *     docker compose run --rm server node server/dist/restore-cli.js /backups/backup-2026-08-21T…
 *     docker compose start server
 *
 * The server then notices by itself: the restore raised the epoch file outside the database above the
 * database it has just been given, so the server halts and answers `restore_pending` until somebody confirms in the console
 * ([08](../../docs/08-backup-restore.md)).
 */
import { loadConfig } from './config.js';
import { connect } from './db.js';
import { openStore } from './blobs/store.js';
import { restoreFrom } from './restore-run.js';

const dir = process.argv[2];
if (!dir) {
  console.error(
    'usage: node server/dist/restore-cli.js <backup directory>\n' +
      'The directory is one of the run directories under the backup destination — the console lists them.',
  );
  process.exit(2);
}

const cfg = loadConfig();
const db = connect(cfg.databaseUrl);

try {
  const out = await restoreFrom(db, dir, {
    blobStorePath: cfg.blobStorePath,
    restoreCommand: cfg.restoreCommand,
    stateFile: cfg.restoreStateFile,
    backupRoot: cfg.backup.destination,
    store: openStore(cfg.blobStorePath),
  });

  if ('kind' in out) {
    // Both refusals are things the operator can act on in one step, so each says the step rather than
    // the state: a count of connections is what "stop the server" looks like from in here.
    if (out.kind === 'server_running') {
      console.error(
        `refusing: ${out.connections} other connection(s) to this database. Stop the server first — ` +
          '`docker compose stop server` — and run this again. A restore under a running server leaves ' +
          'neither the old data nor the new.',
      );
    } else {
      console.error(`refusing: ${out.detail}`);
    }
    process.exit(1);
  }

  for (const address of out.missing) console.error(`not restored: ${address}`);
  console.log('Start the server and confirm the restore in the console: it serves nothing else until then.');
  // A restore that could not bring everything back still HAPPENED, and the operator has to know both
  // halves. Exit 0 with the list, rather than a failure that reads as "nothing was restored".
  process.exit(0);
} finally {
  await db.close();
}
