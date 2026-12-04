import { buildApp } from './app.js';
import { settleInterruptedRuns } from './backup.js';
import { assertPgDumpMatches, legsFor, pgDumpVersion, serverVersionLine } from './backup-legs.js';
import { hasActiveAdministrator } from './bootstrap.js';
import { startBackupSchedule } from './backup-scheduler.js';
import { copyAt } from './backup-copy.js';
import { reconcileRuns, recordOlderRuns } from './backup-reconcile.js';
import { startCollector } from './collector.js';
import { openStore } from './blobs/store.js';
import { loadConfig } from './config.js';
import { connect } from './db.js';
import { openEventsHub } from './events.js';
import { clearRestoreRequest, readRestoreRequest } from './restore-request.js';
import { restoreFrom } from './restore-run.js';
import { restoreHalted, restoreStatus, writeEpochFile } from './restore.js';
import { ensureSchema, SchemaRefusal } from './schema.js';
import { assertWritable } from './writable.js';
import { claimInstance, onClaimLost } from './instance.js';
import { dirname } from 'node:path';

const cfg = loadConfig();
const db = connect(cfg.databaseUrl);

// Asked before the database, because the answer does not need one and because every one of
// these fails later otherwise — the state file after the schema is applied, the destination
// when somebody asks for a backup, the store on the first upload. A mount owned by the wrong
// uid is the ordinary mistake here, and it deserves a sentence rather than an EACCES.
await assertWritable([
  { what: 'the restore state file', dir: dirname(cfg.restoreStateFile), setting: 'RESTORE_STATE_FILE' },
  { what: 'the backup destination', dir: cfg.backup.destination, setting: 'BACKUP_DESTINATION' },
  { what: 'the blob store', dir: cfg.blobStorePath, setting: 'BLOB_STORE_PATH' },
]);

// **One server per database, claimed before anything else touches it** (docs/02, D-144). The
// window, the limiters and the halt live in this process's memory, so a second instance would
// split the database silently; a second boot therefore refuses to start with a sentence naming
// the holder. The claim is a session lock held on one pooled connection until shutdown — a dead
// process releases it by disconnecting, and the pool closing ends it — which is why the signal
// handlers let go of it before they close the pool (`pool.end` waits for checked-out clients).
let releaseInstance!: () => void;
const instanceHeld = new Promise<void>((resolve) => {
  releaseInstance = resolve;
});
// Awaited only until the claim is decided, not for the life of it: resolving lets the boot go
// on while the session underneath stays open and keeps the lock. Awaiting the session itself
// would stall the boot here, before a single route exists and before the signal handlers below.
const claimed = await new Promise<{ refusal: string } | { pid: number }>((resolve, reject) => {
  void db.session(async (c) => {
    const claim = await claimInstance(c);
    if (!claim.ok) {
      resolve({ refusal: claim.holder });
      return;
    }
    onClaimLost(c, (reason) => {
      // Out, like a second boot is turned away: a server that kept serving without the claim
      // is the split D-144 exists to prevent, and the restart that follows claims again.
      console.error(`stopping: ${reason}. A second instance could start beside this one without it.`);
      process.exit(1);
    });
    const me = await c.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    resolve({ pid: me.rows[0]!.pid });
    await instanceHeld;
  }).catch(reject);
});
if ('refusal' in claimed) {
  // Like the schema refusal below: a sentence, then out. A second server that served would
  // still bind and look alive; one that exits is one the orchestrator restarts loudly instead
  // of a database split quietly.
  console.error(
    `refusing to start: ${claimed.refusal}. Running two instances against one database is not supported ` +
      '(docs/02) — stop the one that should not be here and start again.',
  );
  await db.close();
  process.exit(1);
}

// **Before the schema, before anything is served, and that is the whole point.** A restore asked for
// from the console is carried out here, on the way back up: `pg_restore --clean` drops and recreates
// what it restores, and the only moment nothing else holds a connection to this database is the moment
// before this server opens one for serving. The instance claim above is the one connection already
// open, and it stays open on purpose: a second boot must not read this request and lose it, so the
// claim comes first and the restore is told it is ours. The request is cleared BEFORE the attempt — a
// marker that survived a failure would turn one bad restore into a restart loop.
const asked = await readRestoreRequest(cfg.restoreStateFile);
if (asked) {
  console.log(`restore: carrying out the request made by ${asked.by} at ${asked.at}, from ${asked.destination}`);
  await clearRestoreRequest(cfg.restoreStateFile);
  const out = await restoreFrom(db, asked.destination, {
    blobStorePath: cfg.blobStorePath,
    restoreCommand: cfg.restoreCommand,
    stateFile: cfg.restoreStateFile,
    backupRoot: cfg.backup.destination,
    store: openStore(cfg.blobStorePath),
    ours: [claimed.pid],
  }).catch((e: unknown) => {
    // Reported and not rethrown: a server that refused to start because a restore failed would leave
    // an operator with neither the old data reachable nor a way in to see why.
    console.error(`restore FAILED: ${e instanceof Error ? e.message : String(e)}`);
    return undefined;
  });
  if (out && 'kind' in out) {
    console.error(`restore refused: ${out.kind === 'server_running' ? `${out.connections} other connection(s)` : out.detail}`);
  } else if (out) {
    for (const address of out.missing) console.error(`not restored: ${address}`);
    console.log(`restore: done — ${out.checked} referenced file(s) walked, ${out.missing.length} not restored`);
  }
}

// **First, before anything queries a table.** On a fresh installation there is nothing to query
// until this has run: the schema travels inside this image now, not as a file the operator has
// to mount beside the compose file (docs/13). An existing database is brought forward by the migrations
// the image carries; when it cannot be (D-132), the reason is one line in the log and the process exits,
// rather than a stack trace an operator has to read the message out of.
try {
  await ensureSchema(db);
} catch (e) {
  if (!(e instanceof SchemaRefusal)) throw e;
  console.error(`refusing to start: ${e.message}`);
  await db.close();
  process.exit(1);
}
const events = openEventsHub(db);
const app = await buildApp(db, cfg, events);

// The collector shares the blob store with the routes — same path, same directory.
const collectorStore = openStore(cfg.blobStorePath);
const stopCollector = startCollector(db, collectorStore, cfg);

// The PostgreSQL major a dump must match (docs/10), used by both the things here that need it:
// the legs the schedule builds, and the advisory check below. Through the reader that owns the
// fact — `buildApp` needs the same string, and this used to ask for it a second time (D-89).
const versionLine = await serverVersionLine(db);

// A `running` backup row that survived a restart is a lie: the window it recorded went with
// the process, so nothing has been refusing writes since. Nothing else will ever settle it, but
// for the row of a copy just restored from, which the restore above has settled already —
// the `finally` that would have belongs to a process that no longer exists — and a row an
// operator could mistake for a usable copy is the one thing `backup_runs` exists to prevent.
const interrupted = await settleInterruptedRuns(db);
if (interrupted > 0) {
  console.warn(
    `${interrupted} backup run(s) were still marked running from before this restart and have ` +
      'been recorded as failed. Whatever they produced is not a copy to restore from.',
  );
}

// A restore leaves copies on disk that the history does not know, and an older release left copies that do
// not say what they are (D-145). `buildApp` has settled which start this is. Never a reason not to start:
// nothing on disk changes hands, and the next start asks again.
await (restoreHalted() ? reconcileRuns : recordOlderRuns)(db, cfg.backup.destination).catch((e: unknown) => {
  console.warn(`the backup history could not be compared with the directory: ${e instanceof Error ? e.message : String(e)}`);
});

// A backup whose dump cannot read this server's PostgreSQL is a backup that cannot be taken
// — checked at startup (docs/10) so the operator learns it here, at boot, rather than the
// first time somebody needs a copy.
//
// Advisory, and deliberately so: the ENFORCEMENT is `assertReady`, which every run calls
// before it takes the lock, inserts a row or opens the window, so the button refuses with
// nothing started whether or not anybody read this line. Warning here and refusing there is
// not two checks disagreeing — it is the difference between telling somebody early and
// stopping the thing that would go wrong.
try {
  assertPgDumpMatches(await pgDumpVersion(cfg.backup.dumpCommand), versionLine);
} catch (e) {
  console.warn(`backup disabled: ${e instanceof Error ? e.message : String(e)}`);
}

// The schedule (#357, D-141). Off until somebody turns it on in the console, so a server
// nobody configures behaves exactly as it did before this loop existed — the tick reads one
// row, finds `enabled = false`, and does nothing. It lives beside the collector rather than
// inside the app because it is work the server does on its own, not an answer to a request.
const stopSchedule = startBackupSchedule(db, {
  destination: cfg.backup.destination,
  makeLegs: legsFor(cfg, versionLine),
  // The same self-check the button takes: a scheduled copy nobody looks at is exactly the
  // copy whose missing blobs must be on its row rather than discovered at restore time.
  openCopy: (dest) => openStore(copyAt(dest).blobs),
});

if (cfg.serverSecretIsDefault) {
  console.warn(
    'SERVER_SECRET is unset and the development default is in use. It signs access tokens, ' +
      'the delta cursor and the salt an unknown login receives — set it before this server ' +
      'is reachable by anyone else.',
  );
}

if (!(await hasActiveAdministrator(db))) {
  console.warn(
    'No administrator yet: this server answers only /auth/kdf, /auth/bootstrap, /health and ' +
      'the console until the first administrator password is set. Open the console, or POST ' +
      'a password to /auth/bootstrap.',
  );
}

// The restore guard (docs/11): on every successful start the newest epoch this server has
// run with is written to the state file, so a later restore that lowers the database's
// epoch is detectable. When the database is BEHIND the file, the app's hooks will answer
// `restore_pending` to everything but the confirm path — say so here, because a server
// that answers only one endpoint is not a broken one.
//
// `buildApp` has already established whether this server is halted (D-87); this read is for
// the two things only a boot does — telling the operator, and bringing the file up. Both need
// the numbers rather than the yes/no, so it asks for them rather than reusing a flag that
// cannot answer.
const restore = await restoreStatus(db, cfg.restoreStateFile);
if (restore.pending) {
  console.warn(
    `The database's restore_epoch (${restore.dbEpoch}) is behind this server's state file ` +
      `(${restore.fileEpoch}). A restore was made, or failed partway, and was not confirmed — the server is ` +
      'answering only the console and the restore endpoints until it is.',
  );
} else {
  // Not pending: the file was at or below the database. Bring it up to the database so the
  // guard knows the newest value — this is what "writes the current epoch at startup" means.
  await writeEpochFile(cfg.restoreStateFile, restore.dbEpoch);
}

const port = Number(process.env['PORT'] ?? 8080);
// Loopback by default, because a development server that binds every interface is one
// somebody eventually reaches from the network without deciding to allow it. In a
// container there is no loopback worth binding, so HOST is set there instead — and the
// deployment perimeter is the private network, not this line (docs/02).
const host = process.env['HOST'] ?? '127.0.0.1';
await app.listen({ port, host });
console.log(`syncserver listening on ${host}:${port}`);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    // The instance claim first: `pool.end` waits for checked-out clients, so closing the
    // pool while the claim's session is still held would hang the shutdown it is leaving.
    releaseInstance();
    stopCollector();
    stopSchedule();
    void events.close().then(() => app.close()).then(() => db.close()).then(() => process.exit(0));
  });
}
