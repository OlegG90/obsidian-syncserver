/**
 * Making the history agree with the backup directory (D-145).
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
import { missingBlobs } from './backup.js';
import { copyAt, readHalves, whatIsMissing, type BackupCopy } from './backup-copy.js';
import { readRecord, type RunRecord } from './backup-record.js';
import { insideDestination } from './backup-remove.js';
import { openStore } from './blobs/store.js';
import type { Db } from './db.js';

/** When the run began, from the directory's name: `backupRunDir`'s stamp is an ISO instant without `:` and `.`. */
const startedFromName = (dir: string): Date | undefined => {
  const m = /^backup-(\d{4}-\d\d-\d\d)T(\d\d)-(\d\d)-(\d\d)-(\d{3})Z$/.exec(basename(dir));
  const at = m ? new Date(`${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`) : undefined;
  return at && !Number.isNaN(at.getTime()) ? at : undefined;
};

/**
 * A row for a copy that does not say what it is: an older release took it, or its record is damaged.
 *
 * **Its source is `manual`**, which is the answer that cannot delete anything: retention removes only
 * what it knows the schedule took. It is never marked verified, and blobs missing from it are put on the
 * row — a run that died while copying them leaves the same two names on disk as one that finished.
 */
const recordFromDisk = async (db: Db, copy: BackupCopy): Promise<RunRecord> => {
  const started = startedFromName(copy.dir) ?? (await stat(copy.dir)).mtime;
  const wrong = await whatIsMissing(copy);
  if (wrong) {
    return { source: 'manual', started_at: started, finished_at: started, status: 'failed', error: wrong };
  }
  const halves = await readHalves(copy);
  const { missing, checked } = await missingBlobs(db, openStore(copy.blobs));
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
    error: missing.length > 0 ? `${missing.length} of ${checked} blobs missing from the copy` : null,
  };
};

/** The copy's own record, corrected where what is on disk no longer bears it out. */
const recordOf = async (copy: BackupCopy): Promise<RunRecord | undefined> => {
  const record = await readRecord(copy);
  // Written after the dump and never again: the process went while the blobs were being copied.
  if (record?.['status'] === 'running') {
    return { ...record, status: 'failed', finished_at: record['db_done_at'], error: 'interrupted by a restart' };
  }
  const wrong = record?.['status'] === 'ok' ? await whatIsMissing(copy) : undefined;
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

/**
 * Give every run directory in the backup root its row, and every row the place its copy is in.
 *
 * Matched on the directory's **name**: a path in a restored row may be another host's, or another mount's.
 *
 * `restored` is what allows a row to lose its copy. After a restore the row may well be older than the
 * removal; on an ordinary start a directory that is not there is as likely a volume that is not mounted.
 */
export const reconcileRuns = async (
  db: Db,
  root: string,
  opts: { restored: boolean; log?: (message: string) => void },
): Promise<void> => {
  const { restored, log = console.log } = opts;
  const here = new Set(
    (await readdir(root, { withFileTypes: true }))
      .filter((e) => e.isDirectory() && insideDestination(root, join(root, e.name)))
      .map((e) => e.name),
  );
  const rows = await db.query<{ id: string; destination: string; status: string }>(
    `SELECT id::text AS id, destination, status::text AS status FROM backup_runs WHERE destination IS NOT NULL`,
  );

  const unrecorded = new Set(here);
  for (const row of rows) {
    const name = basename(row.destination);
    unrecorded.delete(name);
    // A failure keeps its path: it offers no copy to restore from, and without one the list drops it.
    const destination = here.has(name) ? join(root, name) : restored && row.status === 'ok' ? null : row.destination;
    if (destination === row.destination) continue;
    await db.query(`UPDATE backup_runs SET destination = $2 WHERE id = $1`, [row.id, destination]);
  }

  for (const name of unrecorded) {
    const copy = copyAt(join(root, name));
    try {
      const record = await recordOf(copy);
      const own = record !== undefined && (await addRun(db, copy.dir, record).then(() => true, () => false));
      if (!own) await addRun(db, copy.dir, await recordFromDisk(db, copy));
      log(`backup history: ${name} was on disk with no record of its run, and is listed again`);
    } catch (e) {
      // One directory nobody can read must not keep the others out of the list.
      log(`backup history: ${name} could not be listed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
};
