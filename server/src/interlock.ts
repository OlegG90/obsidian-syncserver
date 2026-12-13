/**
 * One lock, and the rule it carries: a backup and a collector pass never run together.
 *
 * The lock id lived in `collector.ts`, which meant the collector owned a key that `backup.ts` and
 * `schema.ts` both imported — the module that happens to have been written first, rather than the one
 * the rule belongs to. Worse, the rule itself was in three pieces: a blocking acquire in the backup, a
 * try-acquire in the collector, and a module-level `windowOpen` boolean in `backup.ts` that the HTTP
 * hook read to refuse writes.
 *
 * **The boolean is the part that could go wrong.** The refusal window is a sub-interval of holding the
 * lock for a backup — it opens when the lock is granted and never outlives it. Two variables for one
 * interval is two things to keep in step, and a `windowOpen` left true by a path that forgot it is a
 * server refusing every write until it restarts. Here, the window is a property of the hold: letting go
 * drops both at once. A backup may shut the window sooner, with `closeWindow()`, and go on holding the
 * lock while it writes down how the run ended (issue #536).
 *
 * **Two acquisitions, deliberately different, and each is a decision** (docs/08):
 *
 * - a **backup blocks** with a timeout. It waits for a pass already running, so the window is clean from
 *   the moment the lock is granted rather than from the moment it was asked for. `pg_try_advisory_lock`
 *   stood there once and turned a mid-flight collector into a backup that silently did not happen —
 *   and a copy nobody took is worse than one that waited a few seconds. Bounded, because "blocking" and
 *   "for ever" are different promises: a session nobody will release turns an unbounded wait into a hung
 *   process. A scheduled backup waits longer, with `passOver`, before it claims its moment;
 * - a **collector tries** and gives up. It runs hourly and the next pass is an hour away, so skipping
 *   one costs nothing; waiting would hold a session open behind a backup for no reason.
 */
import type { PoolClient } from 'pg';
import type { Queryable } from './db.js';

/**
 * `SYNC` as four ASCII bytes. A session-scoped advisory lock under this key means "a pass or a backup
 * owns the sweepable set right now" — a number the database can compare, which is what advisory locks
 * are, so it needs to be stable and to be one.
 */
export const INTERLOCK_ID = 0x53_59_4e_43;

/** Next to it, so the two can never be the same number by accident (`schema.ts`). */
export const SCHEMA_LOCK_ID = INTERLOCK_ID + 1;

/**
 * The rows of `pg_locks` that are the advisory lock whose key is `$1`. A key that fits in four bytes
 * reads back as `objid`, with `classid = 0`: found by taking the lock and looking.
 */
export const IS_LOCK_1 = `locktype = 'advisory' AND classid = 0 AND objid = $1`;

/** Let go of the lock, and of the window if this hold opened one. */
export type Release = () => Promise<void>;

/** The lock as a backup holds it, with the refusal window open. */
export interface BackupHold {
  /** Accept writes again and keep the lock. `release` does this too, so forgetting it costs time, not writes. */
  closeWindow(): void;
  release: Release;
}

/** The backup this process is taking, if any. One value for both questions, so they cannot disagree. */
let held: { refusing: boolean; writtenDown: Promise<void> } | undefined;

/** Whether writes are being refused right now — what the HTTP hook asks of every write (D-114). */
export const inRefusalWindow = (): boolean => held?.refusing ?? false;

/** Whether a backup is being taken, including the moment after the window when it is being written down. */
export const backupUnderway = (): boolean => held !== undefined;

/** Resolves once no backup is being taken: at once when none is. */
export const backupWrittenDown = async (): Promise<void> => held?.writtenDown;

/** The hold over a lock this connection has just been granted, its window open. */
const holdWithWindowOpen = (lock: PoolClient): BackupHold => {
  let letGo!: () => void;
  const hold = { refusing: true, writtenDown: new Promise<void>((resolve) => (letGo = resolve)) };
  held = hold;
  return {
    closeWindow: () => {
      hold.refusing = false;
    },
    release: async () => {
      held = undefined;
      letGo();
      await lock.query('SELECT pg_advisory_unlock($1)', [INTERLOCK_ID]);
    },
  };
};

/**
 * Take the lock for a backup, waiting up to `waitMs`, and open the refusal window.
 *
 * @returns the hold, or `undefined` when the wait ran out — which the caller reports as `skipped`
 *   rather than swallowing, because a schedule that silently skips has stopped being one.
 */
export const holdForBackup = async (lock: PoolClient, waitMs: number): Promise<BackupHold | undefined> => {
  // **Zero means "do not wait", and `lock_timeout = 0` means the opposite of that** — it turns
  // the timeout OFF, so the statement blocks for ever. A scheduled run that arrives during
  // another backup asks for exactly this case (D-141): that moment is one to let go of. So zero
  // takes the try-form, the same statement the collector uses, and only a positive wait gets
  // a timeout at all.
  if (waitMs <= 0) {
    const got = await lock.query<{ ok: boolean }>('SELECT pg_try_advisory_lock($1) AS ok', [INTERLOCK_ID]);
    if (!got.rows[0]?.ok) return undefined;
    return holdWithWindowOpen(lock);
  }
  await lock.query(`SET lock_timeout = ${waitMs}`);
  try {
    await lock.query('SELECT pg_advisory_lock($1)', [INTERLOCK_ID]);
  } catch {
    return undefined;
  } finally {
    // Reset on BOTH paths, and that is the reason it lives here rather than at the call site: this
    // connection goes back to the pool, and a `lock_timeout` left on it would apply to whatever runs
    // there next. The timeout is this function's to set, so it is this function's to take back.
    await lock.query('SET lock_timeout = DEFAULT');
  }
  return holdWithWindowOpen(lock);
};

/**
 * Wait up to `waitMs` for whoever holds the lock to let go of it, without taking it.
 *
 * Looking every second rather than queueing for the lock, because a queue cannot notice a backup that
 * begins meanwhile.
 *
 * @returns whether the lock is free. `false` at once when a backup is being taken.
 */
export const passOver = async (db: Queryable, waitMs: number): Promise<boolean> => {
  const deadline = Date.now() + waitMs;
  for (;;) {
    if (backupUnderway()) return false;
    const holder = await db.one(
      `SELECT 1 AS x FROM pg_locks
        WHERE ${IS_LOCK_1} AND granted
          AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
      [INTERLOCK_ID],
    );
    if (!holder) return true;
    const left = deadline - Date.now();
    if (left <= 0) return false;
    await new Promise((resolve) => setTimeout(resolve, Math.min(1_000, left)));
  }
};

/** Take the lock for a collector pass, or don't. No window: a sweep refuses nobody. */
export const holdForCollector = async (lock: PoolClient): Promise<Release | undefined> => {
  const got = await lock.query<{ ok: boolean }>('SELECT pg_try_advisory_lock($1) AS ok', [INTERLOCK_ID]);
  if (!got.rows[0]?.ok) return undefined;
  return async () => {
    await lock.query('SELECT pg_advisory_unlock($1)', [INTERLOCK_ID]);
  };
};
