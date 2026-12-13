/**
 * The wire contract, and only that.
 *
 * This package exists for one reason: the server and the plugin both have to know the
 * shape of what passes between them, and two independent copies of that knowledge drift.
 * It is the same rule the documentation follows — one description of one thing.
 *
 * What belongs here: values that appear literally in a request or a response. What does
 * not: server configuration, storage layout, anything cryptographic (raw keys never leave
 * the client — the wrapped envelope is exactly what a request does carry), and anything
 * either side can decide on its own.
 *
 * Normative source: docs/04-sync-protocol.md.
 */

/** A node is a file or a folder, and never changes from one to the other (D-102). */
import type { CreateNodeBody } from './bodies.js';

export type NodeType = 'file' | 'folder';

/** The Argon2id parameters a redeem carries, and the floor the server enforces (D-62). */
export interface KdfParams {
  v: number;
  m: number;
  t: number;
  p: number;
}

/**
 * Every code that carries a **decision** — the `{ "error": … }` a caller is expected to
 * read and act on, rather than merely show.
 *
 * One home, because both sides name these: the server builds them, the client branches on
 * them, and a pair that disagrees compiles perfectly on each side alone. That is not
 * hypothetical here — `restore.lifted` was declared twice and had already drifted.
 *
 * **Request-validation codes are deliberately absent.** `bad_address`, `login_required`,
 * `key_id_required` and their two dozen siblings say a request was malformed; no client
 * branches on them and none should, so naming them here would be twenty entries with no
 * second reader to drift from. A code earns a place in this union by being *decided* rather
 * than *diagnosed*.
 */
export type RefusalCode =
  // The subject does not exist, or the caller may not know that it does (D-20).
  | 'not_found'
  | 'no_such_version'
  // Authentication and the device behind it (D-33, D-90).
  | 'unauthenticated'
  | 'invalid_credentials'
  | 'device_revoked'
  // Quota and its limits (AC-Q2, docs/04).
  | 'frozen'
  | 'over_quota'
  | 'too_large'
  | 'part_too_large'
  | 'too_many_unfinished'
  | 'rate_limited'
  // A write the schema or a precondition refused.
  | 'invalid_write'
  | 'base_mismatch'
  | 'rev_mismatch'
  | 'share_boundary'
  | 'name_taken'
  | 'folder_not_empty'
  // Blob upload, whole and resumable.
  | 'address_mismatch'
  | 'size_mismatch'
  | 'parts_missing'
  // Device pairing (docs/07).
  | 'already_settled'
  | 'not_approved'
  // The backup window (D-114, D-142): this write, not now — ask again once it closes.
  | 'backup_in_progress'
  // The whole server is waiting for a person (D-92, D-107): asking again brings nothing nearer.
  | 'bootstrap_pending'
  | 'restore_pending'
  // A vault that is not the caller's to remove yet.
  | 'named_by_a_share'
  | 'vault_exists'
  // Sharing (docs/05).
  | 'share_not_preparing'
  | 'share_not_active'
  | 'share_not_prepared'
  | 'invite_failed'
  | 'console_account'
  | 'initiator_cannot_be_removed'
  | 'finalization_incomplete';

/**
 * What the **operator** surface refuses, and why it is a union rather than free strings.
 *
 * The sync family below has been one since the beginning, with a compile-time guard in the server that
 * fails when a `kind` grows without a name here. The operator family had neither: `admin/routes.ts` sent
 * string literals, the console mapped five of them to sentences and printed the rest **as identifiers**,
 * on the screen somebody reads at three in the morning. A rename on either side was silent.
 *
 * Being a union buys two things that only work together: the server cannot send a code this file does
 * not declare, and the console cannot ship a code without words for it — its map is typed `Record` over
 * this union, so a new refusal fails to compile until somebody writes the sentence.
 */
export type OperatorRefusalCode =
  // The request named something that is not there, or not there any more.
  | 'not_found'
  | 'already_gone'
  // What a backup can refuse, from its own module (`backup-remove.ts`).
  | 'newest_copy'
  | 'still_running'
  | 'outside_destination'
  | 'not_a_good_copy'
  // The backup surface itself, when the deployment has not configured one or is mid-run.
  | 'backup_not_ready'
  | 'backup_in_progress'
  | 'backup_failed'
  // Restoring, and the epoch guard that follows it (D-92).
  | 'nothing_to_confirm'
  // A malformed administrative request — the field that was missing.
  | 'login_required'
  | 'quota_bytes_required'
  | 'enabled_required'
  // A backup schedule the server will not store (#357, D-141).
  | ScheduleRefusalCode;

/** Why a backup schedule could not be stored — the console has a sentence for each (#357). */
export type ScheduleRefusalCode = 'bad_time' | 'bad_days' | 'no_days' | 'bad_zone' | 'bad_keep';

/**
 * What the console's own way in refuses (#375): creating the first administrator, signing in, and
 * changing that password.
 *
 * A separate union from the operator's, because these are the answers of `/auth/*` rather than of
 * `/admin/*` — but the console renders both, so its map covers both and a code without words for it
 * fails to compile either way. It used to cover only the operator's, and the first screen anybody
 * meets — the one that creates the administrator — printed `login_taken` and `already_bootstrapped`
 * as identifiers.
 */
export type ConsoleAuthRefusalCode =
  // Creating the first administrator.
  | 'login_invalid'
  | 'login_taken'
  | 'password_too_short'
  | 'already_bootstrapped'
  // Signing in, and changing the password of the account signed in.
  | 'login_and_password_required'
  | 'invalid_credentials'
  | 'too_many_attempts'
  | 'current_password_required'
  | 'no_password_to_change';

/**
 * One item of preparation's work list: a node that is not ready to be shared, and why.
 *
 * Here rather than in the server because the client reads it — the whole reason the server
 * computes a list instead of answering "not prepared" is that the other side is the one who
 * can fix it.
 *
 * A type alias rather than an interface, and not by taste: the server reads it straight out
 * of `db.query<T>`, whose `Row` constraint an interface cannot satisfy — it has no implicit
 * index signature.
 */
export type PreparationGap = {
  nodeId: string;
  /** `name` — still under `KV`; `content` — no `KS` envelope for bytes it references. */
  missing: string;
};

/**
 * What each refusal carries **besides** its code.
 *
 * The codes have been a shared union with a compile-time guard since M2; the fields beside
 * them were not, and the asymmetry mattered more than it looked. Several refusals exist
 * precisely to hand back a work list the server went to trouble to compute — which nodes are
 * unprepared, which the finalization pass missed, what the schema actually objected to — and
 * on the client those arrived as `unknown` and were read by hand.
 *
 * A field renamed on one side then compiles on both, and deletes the only sentence a person
 * sees. That is not hypothetical: `detail` reaching the screen is what turned `400
 * invalid_write` into a message naming the node and the rule, and it is a string read out of
 * an untyped object.
 *
 * Codes absent from this map carry nothing but the code.
 */
export interface RefusalDetails {
  invalid_write: { detail: string };
  base_mismatch: { sha256?: string; rev?: number };
  rev_mismatch: { rev?: number };
  /** The node in the way — named on a restore, where it is the caller's; absent when it may be somebody else's (#420). */
  name_taken: { blocked_by?: string };
  rate_limited: { retry_after: number };
  parts_missing: { have: number[] };
  share_not_active: { state: string };
  share_not_preparing: { state: string };
  share_not_prepared: { gaps: PreparationGap[] };
  finalization_incomplete: { missing: string[] };
}

/** Why a write was refused with 409. The server emits all four; the client resolves three as a conflict. */
export type WriteConflict = Extract<RefusalCode, 'base_mismatch' | 'rev_mismatch' | 'share_boundary' | 'name_taken'>;

/** One node as the delta (or the listing) describes it. */
export interface Change {
  node_id: string;
  parent_id: string | null;
  name_enc: string | null;
  name_hmac: string | null;
  name_key_id: string | null;
  op: 'put' | 'del' | 'move' | string;
  rev: number;
  sha256: string | null;
  size: number | null;
  mtime: string;
  share_id: string | null;
  author_id: string | null;
}

/**
 * A key scope this caller can open, as `GET /vaults/{id}` reports it.
 *
 * It lives here because it is the answer to "which key opens what", and both sides act on
 * it: the server decides which scopes a caller may see, the client turns them into keys.
 * It had been written by hand in three places with three different degrees of fidelity —
 * the engine's copy knew nothing of `share_id`, which is the field that pairs a share with
 * the scope its interior is named under.
 */
export interface Scope {
  /** `vault` or `share`. */
  scope: string;
  key_id: string;
  /** Present for a share scope: which share this key belongs to. */
  share_id?: string;
  /** The key itself, wrapped. Absent for the vault's own scope, which needs no delivery. */
  wrapped_key?: string;
  /**
   * How `wrapped_key` is sealed: `vault` under `KV` (the initiator's own copy), `account`
   * as an HPKE envelope to the account's public key (a participant's). The two are opened
   * with different keys, so the client is told rather than left to try both.
   */
  wrapping?: 'vault' | 'account';
}

/**
 * A state the client must show or act on, delivered with the delta rather than pushed.
 *
 * These are **states, not a log**. The server recomputes them on every delta from what is
 * true now, so a client that missed one gets it again and a client that has caught up stops
 * being told — which is the same shape docs/02 gives everything else here: the server holds
 * states, the client renders them, and nothing waits for an answer.
 *
 * A freeze names no share, because being over quota is an ACCOUNT state (SH-20).
 */
export type DeltaEvent =
  | { type: 'share_ended'; share_id: string; at: string }
  | { type: 'account_frozen'; at: string };

/**
 * A vault as it stands when a client opens it: where its tree starts, how far it has got,
 * and which key scopes this caller may read (docs/06).
 *
 * One value per operation, not per question. Every part of it is a fact about the same
 * instant, and the client used to ask for it again for each half it needed — the vault scope
 * for one call, a share's key for the next — which is five requests for one leave and two
 * for every sync, each answering the same thing.
 */
export interface OpenedVault {
  root_node_id: string;
  head_rev: number;
  scopes: Scope[];
}

/** The delta response: the changes since the cursor, and the cursor to carry next (D-24). */
export interface Delta {
  changes: Change[];
  events: DeltaEvent[];
  next_cursor: string;
  has_more: boolean;
}

/**
 * What a restore did: the revision it wrote, and the **ancestor folders it had to lift out
 * of the trash** to put the node back where it belongs (docs/04).
 *
 * `lifted` is a list of node ids, not a flag. It was declared here after the two sides had
 * already disagreed about it — the server returning ids, the client reading a boolean, and
 * an empty array being truthy, so "nothing was lifted" read as "something was". The whole
 * point of this package is that such a pair cannot compile.
 */
export interface RestoreResult {
  rev: number;
  lifted: string[];
}

/** Client-produced key material for a node: the sealed blob's envelopes and dedup tags (docs/06). */
export type Material = Pick<CreateNodeBody, 'blob_envelopes' | 'dedup_tags'>;

/**
 * Why a cursor was rejected with 410. The reason is mandatory, because it decides whether
 * the resync that follows applies deletions — and two of the three do.
 *
 * - `restore`      the server was restored from a backup: it moved BACKWARDS, so a node
 *                  missing from the listing proves nothing. Deletions are NOT applied.
 * - `reset`        the user ran "my client is the source of truth" on this vault.
 *                  Deletions ARE applied.
 * - `journal_ttl`  the cursor is older than the oldest surviving journal row. The server
 *                  moved FORWARDS, so the listing is current. Deletions ARE applied.
 *
 * When a cursor is stale in both epochs at once the reason is `restore`: the protective
 * instruction never loses to the destructive one (D-70).
 */
export type CursorRejection = 'restore' | 'reset' | 'journal_ttl';

/** Why a 400 was returned for a cursor rather than a 410 — a forged tag is malformed, not stale (D-100). */
export type CursorFault =
  /** Not a token this server can verify: start again from an empty cursor, applying no deletions. */
  | 'cursor_unverifiable'
  /** Verifiable, but issued for another account or vault: the same restart, and never a hint of whose. */
  | 'cursor_wrong_subject';

/** The 410 body: a stale cursor, and the reason that decides how the resync reads absence (D-70). */
export type CursorStaleBody = { reason: CursorRejection };

/** The 400 body: a cursor the server cannot verify (D-100). */
export type CursorFaultBody = { error: CursorFault };

/**
 * Why `WS /events` refused a handshake: the `reason` of its `{error: "refused"}` frame, and of
 * the close that follows it (docs/04). Declared here because the server sends it and the
 * plugin decides on it, and a reason one side renamed would otherwise reach the other as the
 * fallback branch, silently.
 */
export type EventsRefusal = 'auth_timeout' | 'no_token' | 'invalid_token' | 'device_revoked';

/**
 * The close `WS /events` makes when the access token it was opened with runs out (docs/04).
 * A type rather than a value, since this package carries none: each side writes the number
 * against it, so the two cannot disagree and still compile.
 */
export type EventsTokenExpired = 4004;

/**
 * The delta cursor payload. Opaque to the client — it is signed, and the client only
 * stores and returns it — but its shape is part of the contract because the server on the
 * other side of a version upgrade has to keep reading it.
 */
export interface CursorPayload {
  /** Format version. */
  v: 1;
  /** Account. A token cannot be replayed against another account… */
  uid: string;
  /** …nor against another vault of the same account. */
  vid: string;
  epoch: {
    /** server_meta.restore_epoch */
    restore: number;
    /** vaults.reset_epoch — per vault (AC-14) */
    reset: number;
  };
  /** Position in this vault's journal. */
  rev: number;
  /** High-watermark pinned on the first page of a series (D-24). */
  hwm?: number;
}

// ---- release version ------------------------------------------------------------

/**
 * The release the whole solution ships as: server, plugin, shared and — once it exists —
 * the management console all carry **one** number, bumped together (D-111).
 *
 * It appears here because it appears literally in a response: `/health` reports the
 * server's, and that is the only way a client can learn it. The **comparison** is not
 * here. Only the client ever asks "can I talk to this?", so the rule that answers it lives
 * on the client, next to the other version it needs — see `plugin/src/version.ts`.
 */
export interface HealthResponse {
  status: string;
  bootstrap_pending: boolean;
  /**
   * The server's release, `major.minor.patch`.
   *
   * Optional because a client may be pointed at a server older than this field: absence
   * means "before 0.1.0", which is a version answer rather than a missing one.
   */
  version?: string;
  /**
   * The newest schema migration the database has had (#354); 0 before it has any.
   *
   * Optional for the same reason as `version`: servers before 0.7.11 do not send it.
   */
  schema?: number;
}

// ---- management console ---------------------------------------------------------

/**
 * One row of `/admin/accounts` — the shape the server builds and the console renders.
 *
 * Here rather than in either side because both touch it: the server's SQL aliases columns
 * to these names, and the console's table reads them. Declared once, a column renamed in
 * the query no longer compiles on both sides and reaches the screen as `undefined`.
 *
 * The byte figures are strings on purpose: they cross a JSON boundary, and a `bigint`
 * would round above 2^53.
 */
export type AccountRow = {
  id: string;
  login: string;
  state: string;
  role: string;
  quotaBytes: string;
  usedBytes: string;
  frozenAt: string | null;
  lastSeenAt: string | null;
  createdAt: string;
  /** For an unclaimed invitation: when it stops being redeemable. */
  inviteExpiresAt: string | null;
  /** How many different problems this account's devices met in the last seven days (#355), however often each repeated. */
  recentProblems: number;
};

/**
 * One row of `GET /admin/sync-problems` (#355, D-134): one device's refusals of one kind, counted.
 *
 * Aliased on its way out, so spelled the way its one reader reads it, like `AccountRow`. `count` is text
 * because the column is a bigint and a JSON number would round it past 2^53 without saying so.
 */
export type SyncProblemRow = {
  userId: string;
  login: string;
  deviceId: string;
  deviceName: string;
  platform: string;
  method: string;
  /** The route template the server matched, never the URL with its ids. */
  route: string;
  status: number;
  /** The refusal's name (`invalid_write`), or `unknown` when the answer carried none. */
  code: string;
  /** The last refusal's own sentence, ids and hashes masked (#433); absent when it carried none. */
  detail: string | null;
  count: string;
  firstAt: string;
  lastAt: string;
};

/**
 * One row of `GET /admin/accounts/:id/devices` — the shape the server builds and the console renders.
 * `GET /auth/devices` answers `OwnDeviceRow` below, which is this plus one field.
 *
 * Here rather than in either side because three of them touch it: the server's SQL, the console's table
 * and the plugin's device list. Declared once, a column renamed in the query no longer compiles on any
 * of them instead of reaching a screen as `undefined`.
 *
 * **Snake_case, unlike `AccountRow` above, and the difference is a rule rather than an accident.** A
 * shape the server *aliases* on its way out — `AccountRow`, `StorageTotals` — is spelled the way its one
 * consumer reads it. This one is spelled the way the **wire** spells it, because it goes to three
 * readers unaliased and the SQL column is already `last_seen_at`: renaming it here would buy a
 * convention and cost a mapping layer at every one of them, which is the mapping #244 was about.
 *
 * `last_seen_at` is as fresh as the access token's lifetime (D-118).
 *
 * A type and not an interface: `db.query` constrains its rows to `Record<string, unknown>`, which an
 * interface does not satisfy because it has no index signature.
 */
export type DeviceRow = {
  id: string;
  name: string;
  platform: string;
  last_seen_at: string | null;
  /**
   * The vault this device syncs (#364, D-139). `null` for a console device, and for one that has not made
   * or opened its vault since the server started asking — it is learned the first time it does.
   */
  vault_id: string | null;
};

/**
 * A device as its **owner** sees it — `GET /auth/devices`, which the plugin lists.
 *
 * The extra field is the whole difference: only the account's own surface can say which row is the
 * device reading it, and that is what a person needs before revoking one. An operator's list has no
 * such row and must not pretend to.
 *
 * Derived rather than restated, so the four shared fields cannot drift apart from `DeviceRow` — which is
 * exactly what they had done: the plugin declared this shape inline in two places (issue #244 fixed the
 * console and the server and left the third reader out).
 */
export type OwnDeviceRow = DeviceRow & { current: boolean };

/**
 * What `GET /admin/storage` answers — the totals only the server can compute (#123).
 *
 * `stored` and `charged` differ, and the difference is the point: a blob referenced by two
 * accounts is stored once and charged twice, so summing what the accounts report would
 * overstate the disk and summing the disk would understate the quotas. Neither number is the
 * other one, and a console adding up its own rows could produce only one of them, wrongly.
 *
 * Strings for the same reason every byte figure here is: they cross a JSON boundary, and a
 * `bigint` would round above 2^53.
 */
export type StorageTotals = {
  /** On disk, counted once per distinct blob. */
  storedBytes: string;
  /** Against quotas, counted once per account that references it. */
  chargedBytes: string;
  blobs: string;
  /** Marked for collection and not yet unlinked — space that is going, not gone. */
  quarantined: string;
};

/**
 * How far a deletion has got, and what it is waiting on (D-55, #123).
 *
 * Deletion is a state and not a button: it dissolves the shares the account initiated and then
 * WAITS for each participant to finalize their own copy, because only their client holds the
 * key to convert it. `awaiting` is that list, and it is what turns "nothing is happening" into
 * "this is what it is happening to".
 */
export type DeletionProgress = {
  state: string;
  /** Participants still converting a copy of a folder this account shared. */
  awaiting: { shareId: string; login: string }[];
  /** True once the account and everything it held are gone. */
  finished: boolean;
};

/**
 * One line of the administrative audit log, as both sides read it.
 *
 * Here for the reason `AccountRow` is: the server writes it and the console renders it, so a
 * column renamed on one side has to fail on the other at compile time rather than arrive as
 * `undefined` in a table.
 *
 * **The logins are snapshots, not references** (D-93). The row survives — and keeps naming —
 * an account that was later renamed or deleted, which is the whole point of a log that only
 * grows: "quota raised by an administrator who no longer exists" is still the answer to what
 * happened.
 */
export type AuditRow = {
  id: string;
  at: string;
  actorLogin: string;
  /** A dotted name: `account.invite`, `account.disable`, `quota.change`. */
  action: string;
  targetLogin: string | null;
  details: Record<string, unknown>;
};

/** Who asked for a backup: a person, or the schedule — `backup_source` in the schema (D-141). */
export type BackupSource = 'manual' | 'schedule';

/**
 * One row of `/admin/backups` — the shape the server builds and the console renders.
 *
 * Here rather than in either side because both touch it, exactly as `AccountRow` is: the
 * server's SQL aliases columns to these names, and the console's history table reads them.
 * They were declared twice (the server called it `BackupRunRow`, the console `BackupRun`)
 * and a field renamed in the query would have reached the screen as `undefined` on a side
 * that still compiled.
 *
 * The byte figures are strings on purpose: they cross a JSON boundary, and a `bigint`
 * would round above 2^53.
 */
export type BackupRun = {
  id: string;
  startedAt: string;
  finishedAt: string | null;
  status: string;
  bytes: string | null;
  blobCount: string | null;
  verifiedAt: string | null;
  error: string | null;
  /** Where this run's copy lives — how a verification or a restore reopens it. */
  destination: string | null;
  /** Who asked for this run (D-141). */
  source: BackupSource;
  /**
   * The refusal window this run held. Shown as a duration, because it is the cost a
   * scheduled backup imposes on every device: the interval in which no new write started.
   */
  windowOpenedAt: string | null;
  windowClosedAt: string | null;
};

/** The backup schedule as the console reads and writes it (#357, D-141). */
export interface BackupSchedule {
  enabled: boolean;
  /** `HH:MM`, in `zone`. */
  time: string;
  /** Weekdays it runs on, 0 = Sunday, ascending and without repeats. */
  days: number[];
  /** An IANA zone name — the one the operator picked, never the container's. */
  zone: string;
  /** How many scheduled copies survive; manual ones are never swept. */
  keep: number;
}

/**
 * The schedule as the console reads it: what is stored, and what the server makes of it.
 *
 * The two limits travel with it because the console has to say them and they are the server's
 * numbers (#405): the card's field and its sentences take them from here rather than from a
 * number typed into the console a second time.
 */
export interface BackupScheduleView extends BackupSchedule {
  /** The moment most recently dealt with — taken, skipped or missed. */
  lastScheduledFor: string | null;
  /** Since when this schedule is the one in force. */
  updatedAt: string;
  /** The most scheduled copies `keep` may ask for. */
  keepMax: number;
  /** How late a missed moment may still be taken; later than this it is recorded as missed. */
  catchUpHours: number;
  /** When it next fires, or null when it is off. */
  nextRun: string | null;
  /** The last scheduled run failed. */
  lastFailed: boolean;
  /** A moment passed over an hour ago and nothing answered it. */
  overdue: boolean;
}

/**
 * Whether a restore is pending, and the two epochs that decide it — `/admin/restore`.
 *
 * Not to be confused with `RestoreResult`, which is what a **client's** restore of a single
 * node returned. This is the **operator's** question about the whole server: is the
 * database behind the state file, which is the halt that needs confirming (docs/08, docs/11).
 */
export interface RestoreStatus {
  /** The epoch the running database holds. */
  dbEpoch: number;
  /** The state file's: the newest epoch this server ran with, or the mark a restore left above it. */
  fileEpoch: number | null;
  /** True when the database is behind the state file — a restore was made or begun and nobody confirmed it. */
  pending: boolean;
}

// The request bodies: plain-JSON schemas the server validates against, and the types inferred
// from the TypeBox that declares them (D-143). Both come from the generated file, where each
// value sits beside its inferred type — two stars with the same names do not merge.
export * from './schemas-gen.js';
