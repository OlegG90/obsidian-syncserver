/**
 * The refusal vocabulary: every way a write can be refused, named as a fact.
 *
 * Five route families used to each declare their own union and map it with their own switch
 * — the same status rule stated five times under five names. They share this one now, and a
 * new refusal is a new member rather than a new switch in a new route.
 *
 * **This module knows nothing about HTTP**, and that is the whole reason it is separate from
 * `refuse-http.ts`. Every service returns a `Refusal`, so every service imported whatever
 * declared it; while the union and the response mapping lived in one file, that meant five
 * services importing a Fastify type to describe a fact about a database write. A management
 * console or a CLI would have inherited the same dependency for the same non-reason.
 *
 * The union names the fact, not the wire: `kind` is the discriminant and the payload fields
 * are the service's own names (`currentSha256`, `retryAfterSeconds`, `blockedBy`). What each
 * one becomes on the wire is `refuse-http.ts` and nowhere else.
 */
import type { PreparationGap, RefusalCode } from '@syncserver/shared';
import type { PoolClient } from 'pg';

export type Refusal =
  | { kind: 'not_found' }
  | { kind: 'no_such_version' }
  | { kind: 'device_revoked' }
  | { kind: 'frozen' }
  | { kind: 'over_quota' }
  | { kind: 'too_large' }
  | { kind: 'part_too_large' }
  | { kind: 'too_many_unfinished' }
  | { kind: 'address_mismatch' }
  | { kind: 'size_mismatch' }
  | { kind: 'share_boundary' }
  /** A folder that still holds live nodes; deleting it would leave them under a deleted parent (#431). */
  | { kind: 'folder_not_empty' }
  /** The content precondition failed: someone else wrote first (D-52). */
  | { kind: 'base_mismatch'; currentSha256: string | null; rev: number }
  /** The revision precondition failed: placement moved on, and it is the subject of the write. */
  | { kind: 'rev_mismatch'; rev: number }
  /** Restoring into a name that has since been taken; no automatic renaming (D-36). */
  | { kind: 'name_taken'; blockedBy?: string }
  | { kind: 'rate_limited'; retryAfterSeconds: number }
  /** The staged parts are not a contiguous run from 1 — a hole a resume fills. */
  | { kind: 'parts_missing'; have: number[] }
  /**
   * The schema refused the write, and `detail` is what it said (see `refusalFromDatabase`).
   */
  | { kind: 'invalid_write'; detail: string }
  /** A pairing was approved or claimed already; both are once-only (docs/06). */
  | { kind: 'already_settled' }
  /** A pairing exists and nobody has approved it yet — a state to wait in, not a fault. */
  | { kind: 'not_approved' }
  /** A share names this vault, and one that is over does until the collector takes its row (D-44). */
  | { kind: 'named_by_a_share' }
  /** That vault id already exists for this account — the ordinary retry, not a fault. */
  | { kind: 'vault_exists' }
  /**
   * The share is past `preparing`, so cancelling it is no longer the right operation —
   * a share somebody may already hold a copy of is ended by finalization, not by a state
   * change. `state` is carried because it decides which operation *is* right.
   */
  | { kind: 'share_not_preparing'; state: string }
  /** Invite and join need an activated share; `state` says how far it actually got. */
  | { kind: 'share_not_active'; state: string }
  /**
   * Activation refused: interior nodes still carry material a participant could not use.
   * The gaps travel with it — the initiator's client has to know WHICH nodes to prepare,
   * and a bare "not prepared" would send it to re-scan the whole subtree.
   */
  | { kind: 'share_not_prepared'; gaps: PreparationGap[] }
  /**
   * An invitation did not apply, and deliberately does not say why: no such account and
   * already a member answer identically, because distinguishing them would turn this into
   * the login oracle D-73 closed on /auth/kdf.
   */
  | { kind: 'invite_failed' }
  /**
   * That login belongs to a CONSOLE account, which has no key to seal an invitation to
   * (D-115). Named rather than folded into the deliberately-silent `invite_failed`, because
   * it is not the case that refusal protects: a console account's existence is not a secret
   * — `admin` is seeded on every installation and documented — while "your invitation went
   * nowhere and nobody will say why" is a bug report waiting to happen.
   */
  | { kind: 'console_account' }
  /** Removing the initiator is not a removal — it ends the share, which is its own act. */
  | { kind: 'initiator_cannot_be_removed' }
  /**
   * A finalization pass that did not cover the whole replica. The missing node ids travel
   * with it: a half-converted folder is one whose files the owner can no longer open, and
   * the client is the only party that can finish the job.
   */
  | { kind: 'finalization_incomplete'; missing: string[] };

/**
 * Every `kind` above is a code `shared` declares, checked here rather than trusted.
 *
 * Without this the union could grow a member the client has no name for, which is exactly
 * the drift `shared` exists to prevent and exactly what happened to `restore.lifted`. The
 * assignment is never executed; it fails at compile time or not at all.
 */
const _everyKindIsDeclared: RefusalCode = null as unknown as Refusal['kind'];
void _everyKindIsDeclared;

/** PostgreSQL's `check_violation` — a CHECK constraint or a trigger's `RAISE`. */
const CHECK_VIOLATION = '23514';
/**
 * `restrict_violation`, which in this schema means one thing only: a trigger that chose to
 * refuse, in a sentence written to be read. PostgreSQL does not raise it on its own — a
 * `RESTRICT` foreign key gives `foreign_key_violation` (23503) — so every 23001 reaching
 * here was authored deliberately by `server/db/schema.sql`.
 */
const RESTRICT_VIOLATION = '23001';
/** The `HINT` `nodes_reject_frozen_write` puts on both of its refusals. */
const FROZEN_HINT = 'frozen';

/** PostgreSQL's `unique_violation`, and the one unique index whose violation is the caller's to hear about. */
const UNIQUE_VIOLATION = '23505';
const SIBLING_NAMES = 'nodes_unique_sibling';

/**
 * A schema refusal, turned into one the caller can act on.
 *
 * The schema is the enforcer of most write rules here, and every trigger in it raises
 * `check_violation` (see AGENTS.md). Unhandled, that arrives as a `500` — which is wrong by
 * this codebase's own rule that a `500` for something the caller could fix is a defect, and
 * wrong in a way that misdirects: the message is usually excellent ("private node … name
 * must use its vault key") and the status says the server broke.
 *
 * The message is passed through rather than replaced. It is the most specific statement
 * available of what was wrong, it was written to be read, and the caller has already been
 * authorised for the vault it names — a second, vaguer sentence composed here would only
 * make the reader guess which of several conditions failed.
 *
 * **Two codes are translated, and they are the two the schema authors itself.**
 * `check_violation` is a `CHECK` or a trigger raising one; `restrict_violation` is a trigger
 * that chose to refuse — the last administrator, a share root that cannot be deleted, a
 * frozen account. Both carry a sentence naming what to do instead. A unique violation, a
 * foreign key or a serialization failure mean something else and often mean a defect on this
 * side, so mapping those to `400` would file the server's own bugs under the caller's name.
 *
 * **One unique violation is not a defect: a sibling's name** (#420). Two devices, or two people
 * in one shared folder, can create the same name at the same moment, and no check before the
 * insert can close that race. It is `409 name_taken` — without the database's own message, and
 * without naming the node in the way, which inside a share may be another participant's.
 */
export const refusalFromDatabase = (e: unknown): Refusal | undefined => {
  const code = (e as { code?: unknown } | null)?.code;
  if (code === UNIQUE_VIOLATION && (e as { constraint?: unknown }).constraint === SIBLING_NAMES) {
    return { kind: 'name_taken' };
  }
  if (code !== CHECK_VIOLATION && code !== RESTRICT_VIOLATION) return undefined;
  // The freeze is the one schema refusal with a name of its own (#339). Answered as
  // `invalid_write` it reached the person as "your write was malformed", and the client's
  // over-quota explanation — keyed on `frozen` — never showed.
  if (code === RESTRICT_VIOLATION && (e as { hint?: unknown }).hint === FROZEN_HINT) return { kind: 'frozen' };
  const detail = (e as { message?: unknown }).message;
  return { kind: 'invalid_write', detail: typeof detail === 'string' ? detail : 'the write violates a schema rule' };
};

/**
 * A transaction whose schema refusals come back as answers instead of as `500`s.
 *
 * The rule is AGENTS.md's — a `500` for something the caller could fix is a defect — and it
 * had been written eight times: twice as a helper in two service files, and six more inline
 * in the sharing module, which needed it most and had it least. Every write family that
 * arrives next would have copied it again.
 *
 * The `db` parameter is structural rather than the `Db` type, and the `PoolClient` import is
 * type-only, so this file keeps the property that made it worth splitting from
 * `refuse-http`: it pulls in nothing at runtime. A fact about a database write should not
 * drag a driver, let alone a web framework, into everything that names it.
 *
 * Anything that is not a `check_violation` still throws. A unique violation or a
 * serialization failure usually means a defect on this side, and mapping them all to `400`
 * would file the server's own bugs under the caller's name.
 *
 * **A refusal the callback RETURNS rolls back, exactly like one the database throws** (#334).
 * `db.tx` rolls back only on an exception, so a callback that wrote and then returned
 * `{ kind: … }` used to have its writes committed under a refusal. Three share operations did
 * exactly that, inside loops that meant to refuse the whole batch: `finalizeLeave` deleted a
 * participant's entire version history and then refused, leaving them still in the share;
 * `joinShare` marked a member joined and then refused with a half-built replica;
 * `prepareShare` committed every item before the one it refused.
 *
 * Fixed here rather than at those three, because the trap was the mechanism: the next loop that
 * refuses mid-batch would not know it needed to. Every caller was checked before this changed —
 * the only others that write before refusing do so with a statement that matched no rows, so
 * rolling it back changes nothing, and no audit `record()` precedes a refusal anywhere.
 */
export const txGuarded = async <T>(
  db: { tx<R>(fn: (c: PoolClient) => Promise<R>): Promise<R> },
  fn: (c: PoolClient) => Promise<T>,
): Promise<T | Refusal> => {
  try {
    return await db.tx(async (c) => {
      const out = await fn(c);
      // Thrown so `db.tx` takes the path that rolls back; caught below and handed back as the
      // answer it was. The caller sees the same refusal either way — only the commit changes.
      if (isRefusal(out)) throw new RefusedInside(out);
      return out;
    });
  } catch (e) {
    if (e instanceof RefusedInside) return e.refusal;
    const refusal = refusalFromDatabase(e);
    if (refusal) return refusal;
    throw e;
  }
};

/** Carries a returned refusal out through `db.tx`'s rollback. Never escapes `txGuarded`. */
class RefusedInside extends Error {
  constructor(readonly refusal: Refusal) {
    super(`refused inside a transaction: ${refusal.kind}`);
  }
}

/**
 * Every refusal kind, typed as a record over the union so the compiler holds the two equal.
 *
 * A kind added to `Refusal` and missed here is a compile error, not a refusal that silently
 * commits — which is the whole failure this set exists to prevent. An extra key is an error too.
 */
const REFUSAL_KINDS: Record<Refusal['kind'], true> = {
  address_mismatch: true,
  already_settled: true,
  base_mismatch: true,
  console_account: true,
  device_revoked: true,
  finalization_incomplete: true,
  folder_not_empty: true,
  frozen: true,
  initiator_cannot_be_removed: true,
  invalid_write: true,
  invite_failed: true,
  name_taken: true,
  named_by_a_share: true,
  no_such_version: true,
  not_approved: true,
  not_found: true,
  over_quota: true,
  part_too_large: true,
  parts_missing: true,
  rate_limited: true,
  rev_mismatch: true,
  share_boundary: true,
  share_not_active: true,
  share_not_prepared: true,
  share_not_preparing: true,
  size_mismatch: true,
  too_large: true,
  too_many_unfinished: true,
  vault_exists: true,
};

/**
 * Whether a transaction callback's result is a refusal rather than a success.
 *
 * By `kind`, against the exhaustive set above. The one other kind-tagged value whose kinds
 * overlap a refusal's is `OwnerAccess` (`not_found`, `frozen`), and it is only ever checked,
 * never returned from a callback — so a success is never mistaken for one.
 */
export const isRefusal = (x: unknown): x is Refusal =>
  typeof x === 'object' &&
  x !== null &&
  typeof (x as { kind?: unknown }).kind === 'string' &&
  Object.hasOwn(REFUSAL_KINDS, (x as { kind: string }).kind);
