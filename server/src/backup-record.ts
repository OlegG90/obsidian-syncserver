/**
 * What a run was, written beside what it produced (D-145).
 *
 * `backup_runs` is inside the database a restore replaces, so a run taken after the copy being put back
 * loses its row while its directory stays. The directory therefore carries the row: without it nothing
 * on disk says who asked for the copy, and retention turns on exactly that (D-141).
 */
import { readFile, rename, writeFile } from 'node:fs/promises';
import { copyAt, type BackupCopy } from './backup-copy.js';
import type { Db } from './db.js';

/**
 * A `backup_runs` row as PostgreSQL spells it in JSON. The fields named are the ones this server reads;
 * the rest is read back by PostgreSQL, which is also what checks it.
 */
export interface RunRecord {
  status?: string;
  db_done_at?: string | Date;
  [column: string]: unknown;
}

/**
 * Put the run's row, as it stands now, into its copy.
 *
 * **Never a reason for a backup to fail**: the copy restores without it. What that costs is said, except
 * where there is no directory to write into — a run that failed before it made one left nothing to label.
 *
 * The id, the path and the administrator are left out: each names something in a database or on a host
 * the copy may outlive. Written aside and renamed, since a torn rewrite would lose a record that was good.
 */
export const writeRecord = async (
  db: Db,
  id: string,
  warn: (message: string) => void = console.warn,
): Promise<void> => {
  try {
    const row = await db.one<{ destination: string | null; record: string }>(
      `SELECT destination, (to_jsonb(r) - '{id,destination,triggered_by}'::text[])::text AS record
         FROM backup_runs r WHERE id = $1`,
      [id],
    );
    if (!row?.destination) return;
    const { record } = copyAt(row.destination);
    await writeFile(`${record}.new`, row.record, 'utf8');
    await rename(`${record}.new`, record);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
    warn(`backup ${id}: its record could not be written beside the copy: ${e instanceof Error ? e.message : String(e)}`);
  }
};

/**
 * The record in this copy, or nothing when it carries none.
 *
 * @throws when there is one and it cannot be read, with the reason.
 */
export const readRecord = async (copy: BackupCopy): Promise<RunRecord | undefined> => {
  const text = await readFile(copy.record, 'utf8').catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return undefined;
    throw e;
  });
  if (text === undefined) return undefined;
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== 'object' || parsed === null) throw new Error('it does not hold a run');
  return parsed as RunRecord;
};

/** Every column a record restores: a new one in `backup_runs` belongs here, or a relisted run loses it. */
const COLUMNS =
  'started_at, finished_at, window_opened_at, window_closed_at, blobs_done_at, db_done_at, ' +
  'status, bytes, blob_count, error, verified_at, source';

/** Give a copy its row back. PostgreSQL reads the record, so a damaged one meets its types and the CHECKs. */
export const addRun = async (db: Db, destination: string, record: RunRecord): Promise<void> => {
  await db.query(
    `INSERT INTO backup_runs (${COLUMNS}, destination)
     SELECT ${COLUMNS}, $2 FROM jsonb_populate_record(NULL::backup_runs, $1::jsonb)`,
    [JSON.stringify(record), destination],
  );
};
