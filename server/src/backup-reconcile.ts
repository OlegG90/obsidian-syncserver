/**
 * Making the history agree with the backup directory after a restore (D-145).
 *
 * A restore brings `backup_runs` back as it stood when the copy was taken. The copies taken since are
 * still on disk with no row: absent from the console, so nobody can restore or remove them, and past the
 * reach of retention, so they stay for ever. And rows come back for copies removed in the meantime.
 *
 * **After the migrations, not inside the restore**: a restored database may carry an older schema, and
 * the rows written here are written in this one's.
 */
import { readdir, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { INTERRUPTED, missingBlobs, whatTheCopyLacks } from './backup.js';
import { copyAt, readHalves, whatIsMissing, type BackupCopy } from './backup-copy.js';
import { startedOf } from './backup-legs.js';
import { readRecord, writeRecord, type RunRecord } from './backup-record.js';
import { insideDestination } from './backup-remove.js';
import { openStore } from './blobs/store.js';
import type { Db } from './db.js';

/**
 * A row for a copy that does not say what it is: an older release took it, or its record is damaged.
 *
 * **Its source is `manual`**, which is the answer that cannot delete anything: retention removes only
 * what it knows the schedule took. It is never marked verified, and blobs missing from it are put on the
 * row — a run that died while copying them leaves the same two names on disk as one that finished.
 */
const recordFromDisk = async (db: Db, copy: BackupCopy): Promise<RunRecord> => {
  const started = startedOf(basename(copy.dir)) ?? (await stat(copy.dir)).mtime;
  const wrong = await whatIsMissing(copy);
  if (wrong) {
    return { source: 'manual', started_at: started, finished_at: started, status: 'failed', error: wrong };
  }
  const halves = await readHalves(copy);
  const lacks = whatTheCopyLacks(await missingBlobs(db, openStore(copy.blobs)));
  const atLeast = (at: Date): Date => (at > started ? at : started);
  const closed = atLeast(halves.copiedAt);
  return {
    source: 'manual',
    started_at: started,
    window_opened_at: started,
    db_done_at: atLeast(halves.dumpedAt),
    blobs_done_at: closed,
    window_closed_at: closed,
    finished_at: closed,
    status: 'ok',
    bytes: halves.bytes,
    blob_count: halves.count,
    error: lacks ?? null,
  };
};

/** The copy's own record, corrected where what is on disk no longer bears it out. */
const recordOf = async (copy: BackupCopy): Promise<RunRecord | undefined> => {
  const record = await readRecord(copy);
  // Written after the dump and never again: the process went while the blobs were being copied.
  if (record?.status === 'running') {
    return { ...record, status: 'failed', finished_at: record.db_done_at, error: INTERRUPTED };
  }
  const wrong = record?.status === 'ok' ? await whatIsMissing(copy) : undefined;
  return wrong ? { ...record, status: 'failed', error: wrong } : record;
};

const addRun = async (db: Db, destination: string, record: RunRecord): Promise<void> => {
  // PostgreSQL reads the record, so its types and the table's CHECKs are what a damaged one meets.
  await db.query(
    `INSERT INTO backup_runs (started_at, finished_at, window_opened_at, window_closed_at, blobs_done_at,
                              db_done_at, status, bytes, blob_count, error, verified_at, source, destination)
     SELECT started_at, finished_at, window_opened_at, window_closed_at, blobs_done_at,
            db_done_at, status, bytes, blob_count, error, verified_at, source, $2
       FROM jsonb_populate_record(NULL::backup_runs, $1::jsonb)`,
    [JSON.stringify(record), destination],
  );
};

/** The run directories in the backup root, by name. */
const runsOnDisk = async (root: string): Promise<Set<string>> =>
  new Set(
    (await readdir(root, { withFileTypes: true }))
      .filter((e) => e.isDirectory() && insideDestination(root, join(root, e.name)))
      .map((e) => e.name),
  );

/**
 * Give every run directory in the backup root its row, and every row the place its copy is in.
 *
 * **Only while a restore is unconfirmed.** On any other start the rows are this server's own, and a
 * directory they do not name is more likely another installation's than a copy that was forgotten.
 *
 * Matched on the directory's **name**: a path in a restored row may be another host's, or another mount's.
 */
export const reconcileRuns = async (
  db: Db,
  root: string,
  log: (message: string) => void = console.log,
): Promise<void> => {
  const here = await runsOnDisk(root);
  // Indistinguishable from a volume that is not mounted, and what would follow is every row losing its copy.
  if (here.size === 0) return;

  const rows = await db.query<{ id: string; destination: string }>(
    `SELECT id::text AS id, destination FROM backup_runs WHERE destination IS NOT NULL`,
  );
  const unlisted = new Set(here);
  for (const row of rows) {
    const name = basename(row.destination);
    unlisted.delete(name);
    // Gone means removed after the restored copy was taken.
    const destination = here.has(name) ? join(root, name) : null;
    if (destination !== row.destination) {
      await db.query(`UPDATE backup_runs SET destination = $2 WHERE id = $1`, [row.id, destination]);
    }
  }

  for (const name of unlisted) {
    const copy = copyAt(join(root, name));
    try {
      log(`backup history: ${name} was taken after the copy restored from; ${await list(db, copy)}`);
    } catch (e) {
      // One directory nobody can read must not keep the others out of the list.
      log(`backup history: ${name} could not be listed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
};

/** Add the copy's row, from its record if that will do. Says which, because it decides what retention may sweep. */
const list = async (db: Db, copy: BackupCopy): Promise<string> => {
  let why = 'it carries no run.json';
  try {
    const record = await recordOf(copy);
    if (record) {
      await addRun(db, copy.dir, record);
      return 'listed again as its run.json describes it';
    }
  } catch (e) {
    why = `its run.json cannot be used (${e instanceof Error ? e.message : String(e)})`;
  }
  await addRun(db, copy.dir, await recordFromDisk(db, copy));
  return `${why}, so it is listed as taken by hand`;
};

/**
 * Write the record into every copy that lacks one, while the database still knows what it was.
 *
 * Copies an older release took have none, and after a restore nothing else could say that the schedule
 * took them. A copy that has one is left alone: each run keeps its own up to date.
 */
export const recordOlderRuns = async (db: Db, root: string): Promise<void> => {
  const here = await runsOnDisk(root);
  const rows = await db.query<{ id: string; destination: string }>(
    `SELECT id::text AS id, destination FROM backup_runs WHERE destination IS NOT NULL AND status <> 'running'`,
  );
  for (const { id, destination } of rows) {
    if (!insideDestination(root, destination) || !here.has(basename(destination))) continue;
    const there = await stat(copyAt(destination).record).then(() => true, () => false);
    if (!there) await writeRecord(db, id);
  }
};
