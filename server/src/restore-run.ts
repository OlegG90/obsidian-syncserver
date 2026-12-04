/**
 * Restoring a backup — the act itself, which until now was three sentences of prose (#155).
 *
 * `pg_restore` appeared nowhere in this repository. Everything built around a restore was what happens
 * *afterwards*: the epoch file that notices a database has gone backwards, the halt that answers every
 * request `restore_pending`, the console's confirmation. The operator having the worst morning of their
 * year was handed a paragraph.
 *
 * **It runs with the server stopped, and both ways in arrange that** (D-92): the CLI because a person
 * stopped it, the console's button because the server exits and does this on the way back up. What the
 * code contributes is the part nobody should have to remember: the order, the refusal, and the report.
 *
 * **Blobs first, then the database** — the opposite of a backup, and for the same reason the backup runs
 * the other way. A database restored ahead of its blobs references content that is not there yet; blobs
 * restored ahead of their database are content nothing references, which is harmless and is what the
 * collector sweeps. The window where a copy is half-applied should be the harmless half.
 */
import { cp } from 'node:fs/promises';
import { missingBlobs, settleRestoredRun } from './backup.js';
import { copyAt, whatIsMissing } from './backup-copy.js';
import type { Db } from './db.js';
import { restoreArgv, runCommand } from './restore-argv.js';
import { announceRestore } from './restore.js';

/** What a restore found, said in the terms an operator acts on. */
export interface RestoreOutcome {
  /** Addresses the restored database references and the restored store does not have. */
  missing: string[];
  /** How many it walked, because "whole" is only meaningful against "all of them". */
  checked: number;
}

export type RestoreRefusal =
  | { kind: 'server_running'; connections: number }
  | { kind: 'not_a_backup'; detail: string };

/**
 * Refuse while anything else is connected to this database.
 *
 * `pg_restore --clean` drops and recreates what it restores. Doing that under a running server is not a
 * race to be careful about — it is a server holding open transactions against tables being dropped, and
 * the outcome is neither the old data nor the new. So the check is "am I alone", which is a question with
 * an exact answer, rather than "is the server stopped", which is a guess about another process.
 *
 * `ours` names the backends this process itself holds open for a reason that does not touch a table: the
 * boot's instance claim (D-144) is taken before the restore and kept across it, and counting it made the
 * booting server refuse every restore as one run "under a live server" — its own.
 */
export const otherConnections = async (db: Db, ours: readonly number[] = []): Promise<number> => {
  const row = await db.one<{ n: string }>(
    `SELECT count(*)::text AS n FROM pg_stat_activity
      WHERE datname = current_database() AND pid <> pg_backend_pid() AND pid <> ALL($1::int[])`,
    [ours],
  );
  return Number(row?.n ?? 0);
};

/**
 * The database this restore will load into — **asked of the connection**, not configured (#171).
 *
 * `pg_restore -d` needs a name, and the only name that can be right is the one the server reads. Taking
 * it from `DATABASE_URL` would be a second place to say it (and that variable may be unset, leaving the
 * name to libpq), while a setting of its own could be pointed at a different database and report success
 * for restoring into the wrong one.
 */
export const currentDatabase = async (db: Db): Promise<string> => {
  const row = await db.one<{ name: string }>('SELECT current_database() AS name');
  if (!row?.name) throw new Error('this connection names no database, so there is nothing to restore into');
  return row.name;
};

/**
 * Put a backup back: the blobs, then the database, then the report.
 *
 * The legs are injected for the reason `backup.ts` gives about its own: what `pg_restore` is called on
 * this host and where the blobs live are deployment facts, while the order and the refusal are rules.
 */
export const restoreFrom = async (
  db: Db,
  dir: string,
  deps: {
    blobStorePath: string;
    restoreCommand: string[];
    /** Where the epoch that outlives a restore is kept; raising it is what halts the next start. */
    stateFile: string;
    /** Where this server keeps its own copies, which decides whether the one restored from is among them. */
    backupRoot: string;
    /** The live store, to ask what the restored database now references and cannot find. */
    store: { size(storageKey: string): Promise<number | undefined> };
    log?: (message: string) => void;
    /** Backends of this very process that the "am I alone" check must not count (see `otherConnections`). */
    ours?: readonly number[];
  },
): Promise<RestoreOutcome | RestoreRefusal> => {
  const log = deps.log ?? console.log;
  // Settled before anything is touched: an empty `RESTORE_DB_COMMAND` is a misconfiguration rather than
  // a refusal an operator can act on mid-restore, and finding it after the blob copy would leave the
  // store written to by a restore that never ran (#171).
  const database = await currentDatabase(db);
  const copy = copyAt(dir);
  const dump = copy.dump;
  const { cmd, args } = restoreArgv(deps.restoreCommand, database, dump);

  const wrong = await whatIsMissing(copy);
  if (wrong) return { kind: 'not_a_backup', detail: wrong };

  const others = await otherConnections(db, deps.ours);
  if (others > 0) return { kind: 'server_running', connections: others };

  // Copied INTO the live store rather than over it: a blob the store has and the copy does not is
  // unreferenced content, which the collector already knows how to remove. Deleting it here would be a
  // restore taking away something it was never asked about.
  log(`restoring blobs from ${copy.blobs} → ${deps.blobStorePath}`);
  await cp(copy.blobs, deps.blobStorePath, { recursive: true, force: true });

  log(`restoring the database from ${dump} into ${database}`);
  // Announced before the first table is dropped, and again whichever way it ended. A failure is
  // announced too: whether `pg_restore` stopped before or after changing something is not knowable
  // from here, and a halt nobody needed costs one confirmation, while serving half a restore costs notes.
  await announceRestore(db, deps.stateFile);
  try {
    await runCommand(cmd, args);
  } catch (e) {
    // Why `pg_restore` failed is the answer the operator needs, and half a database may not be able to
    // say its epoch. The mark left above is what halts the server; this one can only raise it.
    await announceRestore(db, deps.stateFile).catch(() => undefined);
    throw e;
  }
  await announceRestore(db, deps.stateFile);

  // Bookkeeping about the copy, and the restore has already happened: a failure here is said and not
  // thrown, or the caller would report a restore that worked as one that did not.
  await settleRestoredRun(db, dir, deps.backupRoot).catch((e: unknown) => {
    log(`the row of the copy restored from could not be settled: ${e instanceof Error ? e.message : String(e)}`);
  });

  // The report the decision in docs/08 promised and nothing produced. Asked of the LIVE store now that
  // both halves are back, which is the only moment the question means anything.
  const out = await missingBlobs(db, deps.store);
  if (out.missing.length === 0) {
    log(`restored: all ${out.checked} referenced files are present`);
  } else {
    log(
      `restored, with ${out.missing.length} of ${out.checked} referenced files NOT restored. ` +
        'Those notes exist and their content does not; the addresses are listed above so they can be ' +
        'named to whoever wrote them.',
    );
  }
  return out;
};
