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

/** A `backup_runs` row as PostgreSQL spells it in JSON. Read back by PostgreSQL too, which checks it. */
export type RunRecord = Record<string, unknown>;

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

/** The record in this copy, or nothing: absent, torn and edited into nonsense all mean "ask the disk". */
export const readRecord = async (copy: BackupCopy): Promise<RunRecord | undefined> => {
  try {
    const parsed: unknown = JSON.parse(await readFile(copy.record, 'utf8'));
    return typeof parsed === 'object' && parsed !== null ? (parsed as RunRecord) : undefined;
  } catch {
    return undefined;
  }
};
