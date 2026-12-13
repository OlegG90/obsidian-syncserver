/**
 * The protocol of docs/04, as functions.
 *
 * Nothing here encrypts, decides or remembers anything: names arrive already encrypted and
 * blobs already sealed. That is deliberate — the one place that knows plaintext is the
 * engine above it, and a client that took a `string` name would eventually be handed one.
 *
 * Statuses that mean something are RETURNED, not thrown. `409` on a stale base, `410` with
 * its reason, `404` on a blob the caller does not hold — each is an instruction to the
 * engine, and an exception would only be caught to read the status back out.
 */
import type { ApprovePairingBody, BeginPairingBody, ChangePassphraseBody, ClaimPairingBody, CreateNodeBody, CreateShareBody, CreateVaultBody, FinalizeLeaveBody, InviteBody, JoinShareBody, KekVerifierBody, LoginBody, LookupPairingBody, PrepareShareBody, PutContentBody, RecoverBody, RecoveryCodeBody, RedeemBody, RefreshBody, RemoveVaultBody, RenameDeviceBody, RestoreVersionBody } from '@syncserver/shared';
import type {
  Change,
  CursorFault,
  CursorFaultBody,
  CursorRejection,
  CursorStaleBody,
  Delta,
  HealthResponse,
  KdfParams,
  Material,
  NodeType,
  OpenedVault,
  OwnDeviceRow,
  Scope,
  RefusalCode,
  RefusalDetails,
  RestoreResult,
  WriteConflict,
} from '@syncserver/shared';
import {
  BLOB_TIMEOUT_MS,
  DEFAULT_TIMEOUT_MS,
  REACHABLE_TIMEOUT_MS,
  UnreachableError,
  withTimeout,
  type HttpRequest,
  type HttpResponse,
  type Transport,
} from './transport.js';

/**
 * The client's parsed result of a refused write: the wire body is `{ error: <code> }`, this
 * is the three codes a PUT can produce, read from the `error` field rather than assumed from
 * the shape (docs/04). `name_taken` (restore) is a thrown `ApiError`, not a conflict to resolve.
 */
export interface PutConflict {
  conflict: Extract<RefusalCode, 'base_mismatch' | 'rev_mismatch' | 'share_boundary'>;
  /** What the content actually is now — the difference between "same text reached twice" and a real conflict. */
  sha256?: string;
  rev?: number;
}

/** The client's marker for a 410: the wire body is just `{ reason }`; `rejected` is this side's flag. */
export interface CursorRejected {
  rejected: true;
  reason: CursorRejection;
}

/**
 * The client's marker for the **400** a cursor can draw: it is not a token this server can
 * verify, or it was issued for another subject (D-100).
 *
 * Returned rather than thrown, unlike every other 400, and the difference is which side
 * owns the decision. A malformed request is the caller's mistake; this is a *policy* — the
 * engine's answer is "resync from an empty cursor, applying no deletions", and a policy
 * that arrives as an exception is one the seam does not declare and the next consumer of
 * `VaultWire` would have to learn by reading this file.
 */
export interface CursorUnverifiable {
  unverifiable: true;
  fault: CursorFault;
}

/** One envelope: the content key wrapped to a scope. A blob may have several — one per scope that sees it. */
export interface Envelope {
  scopeId: string;
  wrappedKey: string;
}

export class ApiError extends Error {
  /**
   * The refusal's own fields, parsed once.
   *
   * Several refusals carry a **work list** rather than only a name: `share_not_prepared`
   * says which nodes are still under the wrong key, `finalization_incomplete` says which
   * were missed. The server composes those precisely so the client does not have to
   * re-scan a subtree to find what it already knows — and until now every caller saw
   * `409 share_not_prepared` and nothing else, because the body sat unparsed in a string.
   *
   * Empty when the body is not an object, which is the honest answer for a refusal that
   * carries nothing.
   */
  readonly details: Record<string, unknown>;

  constructor(
    readonly status: number,
    readonly code: string,
    readonly body: string,
  ) {
    super(`${status} ${code}`);
    this.details = parseDetails(body);
  }

  /**
   * The fields this refusal carries, if it is the one being asked about.
   *
   * Typed by the code, which is the only thing that decides what the body holds (`shared/`,
   * `RefusalDetails`). Asking for the wrong pair does not compile, and a field renamed on the
   * server stops compiling here rather than quietly reading `undefined` — which is how a work
   * list the server computed becomes a screen that says nothing.
   */
  carries<K extends keyof RefusalDetails>(code: K): RefusalDetails[K] | undefined {
    return this.code === code ? (this.details as RefusalDetails[K]) : undefined;
  }

  /** Whether this is that refusal — against a code `shared` declares, so a typo does not compile. */
  is(code: RefusalCode): boolean {
    return this.code === code;
  }
}

/** Over a volume limit, or a server (or the proxy before it) that cannot answer at this moment. */
const TRANSIENT_STATUSES: readonly number[] = [429, 502, 503, 504];

/**
 * Whether a failure ends by itself, so the same request later may well succeed (docs/04).
 *
 * By status, because a proxy's `502` carries none of this server's codes — and then by reason for the
 * two `503`s that wait for a person to act, which no amount of asking brings nearer.
 */
export const isTransient = (e: unknown): boolean =>
  e instanceof UnreachableError ||
  (e instanceof ApiError && TRANSIENT_STATUSES.includes(e.status) && !e.is('bootstrap_pending') && !e.is('restore_pending'));

/** Never throws: a body that is not JSON is a refusal without fields, not a second failure. */
const parseDetails = (body: string): Record<string, unknown> => {
  if (!body) return {};
  try {
    const parsed: unknown = JSON.parse(body);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

/** The one sealing this client writes (`crypto/blob.ts`), named on every blob it uploads. */
const ENC_ALG = 'xchacha20-poly1305';

/** docs/04: 8 MB per part, up and down, and for an upload also the threshold for using parts at all. */
const PART_BYTES = 8 * 1024 * 1024;


/**
 * A body's entry with its name whole: the server's schema leaves the four name fields to the route
 * to check (`badName`), and this client always sends all four.
 */
type Named<T> = T & Required<Pick<T, Extract<'node_id' | 'name_enc' | 'name_hmac' | 'name_key_id', keyof T>>>;

/** One node converted to the share key, with the material its bytes need under it. */
export type PrepareItem = Named<NonNullable<PrepareShareBody['items']>[number]>;

/**
 * One node converted back to the vault key, when a participant leaves. The same material under
 * other names — deliberately, so a body meant for one endpoint fails at the other.
 */
export type FinalizeNode = Named<NonNullable<FinalizeLeaveBody['nodes']>[number]>;

/**
 * One row of a share's membership: who holds a copy of the folder, and who has not answered
 * yet.
 *
 * The two are one list on purpose: an outstanding invitation is a row like any other, and a
 * caller that had to fetch them separately would be free to forget one.
 */
export interface ShareMember {
  user_id: string;
  login: string;
  is_initiator: boolean;
  invited_at: string;
  joined_at: string | null;
  finalizing: boolean;
}

/**
 * What the account is using, and whether it has been stopped for using too much (`GET /usage`).
 *
 * A freeze is an account **state**, not a message (docs/02): the server does not ask
 * anything, it stops accepting what would grow usage and waits. Which means the only way a
 * person learns of it is a surface that says so — and until the status line showed this there
 * was none, in any client, while the server computed and shipped the fact on every delta page
 * to nobody.
 */
export interface AccountUsage {
  used: number;
  quota: number;
  frozen: boolean;
}

/** A share this account is in (`GET /shares`, `joined`). */
export interface JoinedShare {
  share_id: string;
  vault_id: string | null;
  is_initiator: boolean;
  state: string;
  /** This member's OWN root for the share — a different node in each participant's vault. */
  root_node_id: string | null;
}

/** One entry of the trash (`GET /vaults/:id/trash`). */
export interface TrashEntry {
  node_id: string;
  parent_id: string | null;
  name_enc: string | null;
  type: string;
  deleted_at: string;
  versions: number;
  /** The scope the name is under — a trashed node of a share is still under `KS`. */
  name_key_id: string | null;
  share_id: string | null;
}

/** One node still carrying a share in this vault (`GET /shares/:id/replica`). */
export interface ReplicaEntry {
  node_id: string;
  name_enc: string | null;
  name_key_id: string | null;
  type: string;
  deleted: boolean;
  sha256: string | null;
  /** The server's answer to "does this still need KV material" — not the client's guess. */
  needs_vault_material: boolean;
  /** Superseded blobs of the same node that still owe an envelope; no tag is possible. */
  history_needing_material: string[];
}

/**
 * One interior node of a share being prepared (`GET /shares/:id/preparation`) — the trash
 * included, which no listing of the client's own holds.
 */
export type PreparationEntry = Omit<ReplicaEntry, 'needs_vault_material'> & {
  /** The server's answer to "does the head still need KS material" — not the client's guess. */
  needs_share_material: boolean;
};

/**
 * How many 64-character identifiers travel in one query string (issue #230).
 *
 * **The arithmetic is the whole reason for the number.** A `sha256` address or a dedup tag is 64 hex
 * characters, and with its separator that is 65 bytes of request line each. Node refuses a request whose
 * header block — the request line included — passes 16 KB, and answers `431` before Fastify sees any of
 * it, so an unbatched lookup dies at about 250 items. A vault of a few hundred notes crosses that on its
 * FIRST sync and can never sync again: `SyncEngine` tags every local file it scanned, not every file that
 * changed, so the ceiling is a function of vault size rather than of how much moved.
 *
 * Sixty, not two hundred and forty. The transport ceiling is not the binding one — a reverse proxy in
 * front of this server commonly caps a request line at 4 KB, and sizing against the limit that happens
 * to apply today is how this defect gets rediscovered behind nginx. Sixty items is a little under 4 KB
 * with the path and the bearer token counted. How many batches are in the air at once is
 * `LOOKUP_CONCURRENCY`, below.
 */
const LOOKUP_BATCH = 60;

/** `[]` in, nothing out — so a caller with nothing to ask makes no request at all. */
const inBatches = <T>(items: readonly T[]): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += LOOKUP_BATCH) out.push(items.slice(i, i + LOOKUP_BATCH));
  return out;
};

/**
 * How many of those batches are in the air at once (issue #250).
 *
 * **They used to go one at a time**, and the note that made them do so said a vault large enough to need
 * several batches was one whose owner was already waiting for a scan. That was written when a pass
 * followed a button press and the scan meant the **read** — which #237 has since removed. Measured on a
 * real vault afterwards: 508 files, nine batches, and the nine round trips were about ninety
 * milliseconds against thirty for the whole server tree. The longest thing in a pass that does nothing
 * was the waiting.
 *
 * Six, which is what a browser allows one host and therefore what a home server is likely to have been
 * sized for. The point is not to make it as parallel as possible: an unattended pass now runs every time
 * the vault settles (#238), and a plugin that answers that by opening eighty connections to somebody's
 * NAS has moved the cost rather than removed it.
 */
const LOOKUP_CONCURRENCY = 6;

/**
 * Run `work` over every item, at most `LOOKUP_CONCURRENCY` at a time, answers in the order asked.
 *
 * A rolling pool rather than groups of six awaited in turn: with groups, one slow batch holds up the
 * five it happened to be grouped with, and a home server reached over a VPN is exactly where one batch
 * is slower than its neighbours.
 */
const inFlight = async <T, R>(items: readonly T[], work: (item: T) => Promise<R>): Promise<R[]> => {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const mine = next++;
      out[mine] = await work(items[mine]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(LOOKUP_CONCURRENCY, items.length) }, worker));
  return out;
};

/**
 * How a token refresh went: a new access token; a server that could not be asked — offline, timed
 * out, or answering something other than a verdict on the token; or a refresh token it no longer
 * accepts, spent or its device revoked.
 *
 * Three answers rather than a yes/no because the two failures call for opposite things. A spent
 * token is gone for good and nothing should ask with it again; a server that could not be asked
 * has said nothing about the token, which will work the moment it answers.
 */
export type RefreshOutcome = 'ok' | 'unavailable' | 'spent';

export class SyncClient {
  private access: string | undefined;
  /**
   * From the most recent `login` or `redeem`. Its whole purpose is to outlive the access
   * token WITHOUT the passphrase: `send` spends it to mint a new access token in place when
   * a request meets an expired one. The access token lives 15 minutes (docs/04); a sync of a
   * vault with enough files runs longer than that, and without this it would die partway
   * through with `401 unauthenticated` and have to be started over by hand.
   */
  private refresh: string | undefined;
  /** One `/auth/refresh` in flight at a time, so several requests hitting 401 together do not send several. */
  private refreshing: Promise<'ok' | 'spent'> | undefined;

  constructor(
    private readonly baseUrl: string,
    private readonly transport: Transport,
    /** Overridable mainly so a test can prove a hung call is bounded without waiting 30 real seconds for it. */
    private readonly defaultTimeoutMs = DEFAULT_TIMEOUT_MS,
    /**
     * The part size of a resumable upload, and by that fact the threshold above which one
     * is used at all — docs/04 makes them one number, because a one-part resumable upload
     * costs a retry exactly what a retried `POST` costs. A download asks for as much at a time.
     *
     * The server enforces this as a **ceiling**, so a smaller value is always legal; a test
     * lowers it to exercise several parts without moving megabytes.
     */
    private readonly partBytes = PART_BYTES,
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
  }

  setAccessToken(token: string | undefined): void {
    this.access = token;
  }

  setRefreshToken(token: string | undefined): void {
    this.refresh = token;
  }

  /** The current access token, for the change-notification channel (docs/04). */
  getAccessToken(): string | undefined {
    return this.access;
  }

  private async send(
    req: Omit<HttpRequest, 'url'> & { path: string; auth?: boolean; timeoutMs?: number },
    retried = false,
  ): Promise<HttpResponse> {
    const headers: Record<string, string> = { ...req.headers };
    if (req.auth !== false && this.access) headers['authorization'] = `Bearer ${this.access}`;

    let res: HttpResponse;
    try {
      res = await withTimeout(
        this.transport({ method: req.method, url: this.baseUrl + req.path, headers, body: req.body }),
        req.timeoutMs ?? this.defaultTimeoutMs,
      );
    } catch (e) {
      // The transport hands every status back, so whatever it throws is "nothing answered" (#440).
      throw new UnreachableError(this.baseUrl, e instanceof Error ? e.message : String(e));
    }

    // Refreshed and retried ONCE, and only for the one 401 that refreshing can fix: an
    // expired or otherwise invalid access token. `device_revoked` is also a 401 (on the
    // upload path) and refreshing would not help it — `/auth/refresh` excludes a revoked
    // device's token by the same condition — so retrying it would only trade one failure
    // for a less specific one. `auth === false` requests (kdf, redeem, login, refresh
    // itself) are never retried, which is what stops this from recursing into itself.
    if (res.status === 401 && req.auth !== false && !retried && this.refresh && errorIs(res.text(), 'unauthenticated')) {
      // A refresh the server could not answer rejects with what stopped it, and that is the
      // failure to report rather than the expired token it was curing: offline, or a server
      // mid-backup, read as `401 unauthenticated` tells the user to sign in again when nothing
      // about their session is wrong.
      if ((await this.refreshed()) === 'ok') return this.send(req, true);
    }

    return res;
  }

  /** Refresh the access token now, and say how it went. */
  refreshToken(): Promise<RefreshOutcome> {
    return this.refreshed().catch((): RefreshOutcome => 'unavailable');
  }

  /**
   * The refresh itself: `ok` or `spent`, or rejected with whatever kept the server from answering.
   *
   * **The refresh token is let go only when the server refuses it** (`401`). Offline is a failure
   * too, and a token let go then is one the session cannot get back: the network returns, the
   * server answers, and every request is a `401` until the vault is locked and opened again.
   *
   * Single-flight: every request that meets an expired token at once waits on the same refresh.
   */
  private refreshed(): Promise<'ok' | 'spent'> {
    if (this.refresh === undefined) return Promise.resolve('spent');
    this.refreshing ??= (async (): Promise<'ok' | 'spent'> => {
      try {
        const out = await this.json<{ access: string }>('POST', '/auth/refresh', { refresh: this.refresh! } satisfies RefreshBody, { auth: false });
        this.access = out.access;
        return 'ok';
      } catch (e) {
        if (!(e instanceof ApiError) || e.status !== 401) throw e;
        // Spent, invalid, or its device revoked — the one answer that is about the token. Let go,
        // so the next 401 does not retry a refresh that can only fail the same way again.
        this.refresh = undefined;
        return 'spent';
      } finally {
        this.refreshing = undefined;
      }
    })();
    return this.refreshing;
  }

  /** JSON in, JSON out, with the failure shape the server actually uses: `{error: "..."}`. */
  private async json<T>(
    method: HttpRequest['method'],
    path: string,
    body?: unknown,
    opts: { auth?: boolean; headers?: Record<string, string>; expect?: number[]; timeoutMs?: number } = {},
  ): Promise<T> {
    const res = await this.send({
      method,
      path,
      headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...opts.headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      ...(opts.auth === undefined ? {} : { auth: opts.auth }),
      ...(opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }),
    });

    const ok = opts.expect ?? [200, 201, 204];
    if (!ok.includes(res.status)) throw refused(res);
    return (res.text() ? JSON.parse(res.text()) : undefined) as T;
  }

  // ---- account -----------------------------------------------------------------

  health(): Promise<HealthResponse> {
    return this.json('GET', '/health', undefined, { auth: false });
  }

  /**
   * Whether anything answers, asked on a short clock (#440): throws `UnreachableError` when not.
   *
   * Asked before the passphrase is, because opening a session costs a second of Argon2id on the
   * thread that draws Obsidian and then needs the server anyway. Offline, every attempt paid that
   * second — and the prompt before it — to learn what this learns in a few.
   */
  async reachable(): Promise<void> {
    await this.json('GET', '/health', undefined, { auth: false, timeoutMs: REACHABLE_TIMEOUT_MS });
  }

  /**
   * Pre-auth, and it answers an unknown login with a deterministic fake rather than a 404
   * (D-73) — so a caller cannot read "no such account" out of it, and must not try.
   */
  kdf(login: string): Promise<{ account_salt: string; kdf_params: KdfParams }> {
    return this.json('GET', `/auth/kdf?login=${encodeURIComponent(login)}`, undefined, { auth: false });
  }

  redeem(body: RedeemBody & { kdf_params: KdfParams }): Promise<{
    access: string;
    refresh: string;
    device_id: string;
    vault_id: string;
    root_node_id: string;
    user_id: string;
  }> {
    return this.json('POST', '/auth/redeem', body, { auth: false });
  }

  login(body: LoginBody): Promise<{
    access: string;
    refresh: string;
    user_id: string;
    enc_privkey: string;
    /** True for an account that predates recovery: only a client with the phrase can fix it. */
    needs_kek_verifier?: boolean;
    /**
     * A hash of the envelope the account is currently behind (#138).
     *
     * Absent from a server older than 0.5.2, which is why the client treats "no fingerprint"
     * as "nothing to compare" rather than as a mismatch: a device must not announce a
     * passphrase change because the server is old.
     */
    seed_fingerprint?: string;
  }> {
    return this.json('POST', '/auth/login', body, { auth: false });
  }

  /**
   * The current seed envelope, for a device whose own copy is stale (#138).
   *
   * Takes the proof, not just the token: the envelope is an offline target for guessing the
   * passphrase, so knowing the passphrase is what buys it.
   */
  seedEnvelope(kekVerifier: string): Promise<{ wrapped_seed: string }> {
    return this.json('POST', '/auth/seed-envelope', { kek_verifier: kekVerifier } satisfies KekVerifierBody);
  }

  /** File this account's recovery verifier — on a backfill, or after a passphrase change. */
  setKekVerifier(kekVerifier: string): Promise<void> {
    return this.json('PUT', '/auth/kek-verifier', { kek_verifier: kekVerifier } satisfies KekVerifierBody, { expect: [204] });
  }

  /**
   * Retire this device on the way out of a disconnect. Best effort by nature — the point of
   * disconnecting is often that this device is about to stop existing.
   */
  revokeDevice(deviceId: string): Promise<void> {
    return this.json('DELETE', `/auth/devices/${deviceId}`, undefined, { expect: [204] });
  }

  /**
   * Rename one of this account's devices (#356) — any of them, which is the point of the list it serves.
   * A 404 when it is not this account's, is revoked, or is the console's; a 400 names what is wrong with
   * the name.
   */
  renameDevice(deviceId: string, name: string): Promise<void> {
    return this.json('PUT', `/auth/devices/${deviceId}`, { name } satisfies RenameDeviceBody, { expect: [204] });
  }

  /**
   * Ask for the account back, holding nothing but a proof (D-112).
   *
   * Anonymous by necessity: a device with no seed has no `auth_secret` and nothing to
   * authenticate with, which is the shape of the whole problem.
   */
  recover(body: RecoverBody): Promise<{
    seed_envelope: string;
    opened_by: 'passphrase' | 'recovery_code';
    enc_privkey: string;
    account_salt: string;
    kdf_params: KdfParams;
    user_id: string;
    device_id: string;
  }> {
    return this.json('POST', '/auth/recover', body, { auth: false });
  }

  // ---- pairing a second device (docs/07) ---------------------------------------

  /**
   * Anonymous by necessity: a device with no seed has no `auth_secret` and nothing to
   * authenticate with. It registers where to send the seed and a hash of the code the
   * human is about to carry — never the code itself (D-110).
   */
  beginPairing(body: BeginPairingBody): Promise<{ pairing_id: string }> {
    return this.json('POST', '/auth/pairings', body, { auth: false });
  }

  /**
   * Put the account behind a different passphrase: the new envelope and the verifier for the
   * same KEK, which move together or not at all (D-34).
   */
  setPassphrase(body: ChangePassphraseBody): Promise<void> {
    return this.json('PUT', '/auth/passphrase', body, { expect: [204] });
  }

  /**
   * The devices that can reach this account (#156).
   *
   * `current` is the server's answer and not this client's guess: the token carries which device it was
   * issued to, and "which of these am I" is the one thing a person looking at several cannot be asked.
   */
  devices(): Promise<{
    devices: OwnDeviceRow[];
    /** How stale `last_seen_at` can be: the server writes it on a refresh (D-118, #386). */
    seen_within_seconds: number;
  }> {
    return this.json('GET', '/auth/devices');
  }

  /**
   * Whether this account has a recovery code (M7). A boolean is all there is to ask for —
   * a code the server could show again would be a code the server could use.
   */
  recoveryCodeState(): Promise<{ present: boolean }> {
    return this.json('GET', '/auth/recovery-code');
  }

  /**
   * File a recovery code, or replace the one there is. `replaced` is the half the client
   * cannot know on its own, and the half a person needs to hear: the old code has stopped
   * working.
   */
  setRecoveryCode(body: RecoveryCodeBody): Promise<{ replaced: boolean }> {
    return this.json('PUT', '/auth/recovery-code', body);
  }

  /** What to seal to. Precedes approval, because sealing needs the waiting device's key. */
  lookupPairing(body: LookupPairingBody): Promise<{ device_pubkey: string }> {
    return this.json('POST', '/auth/pairings/lookup', body);
  }

  /** From an authorised device, addressed by the secret alone — there is no id to carry. */
  approvePairing(body: ApprovePairingBody): Promise<{ device_pubkey: string }> {
    return this.json('POST', '/auth/pairings/approve', body);
  }

  /**
   * Take the envelope, once. `undefined` means **not yet approved** — the pairing is real
   * and the caller should keep asking, which is why that case is not an error here: a
   * polling loop written against exceptions would treat waiting as failure.
   */
  async claimPairing(
    pairingId: string,
    body: ClaimPairingBody,
  ): Promise<
    | {
        seed_envelope: string;
        enc_privkey: string;
        account_salt: string;
        kdf_params: KdfParams;
        device_id: string;
        user_id: string;
      }
    | undefined
  > {
    try {
      return await this.json('POST', `/auth/pairings/${pairingId}/claim`, body, { auth: false });
    } catch (e) {
      // Both mean "not yet": nobody has approved it, or the server is mid-backup and turns every
      // claim away until the window shuts (D-142). Neither is a reason to give the pairing up — a
      // refusal thrown from here ends it, and the person holding the code starts again.
      if (e instanceof ApiError && (isCode(e.code, 'not_approved') || isCode(e.code, 'backup_in_progress'))) {
        return undefined;
      }
      throw e;
    }
  }

  usage(): Promise<AccountUsage> {
    return this.json('GET', '/usage');
  }

  // ---- vaults ------------------------------------------------------------------

  listVaults(): Promise<{ id: string; name_enc: string; nodes?: number; bytes?: string; shared?: boolean }[]> {
    return this.json('GET', '/vaults');
  }

  createVault(id: string, nameEnc: string): Promise<{ id: string; root_node_id: string }> {
    return this.json('POST', '/vaults', { id, name_enc: nameEnc } satisfies CreateVaultBody);
  }

  /** Where a client starts syncing: the root, the head, and the key scope per scope (docs/06). */
  openVault(vaultId: string): Promise<OpenedVault> {
    return this.json('GET', `/vaults/${vaultId}`);
  }

  /**
   * Remove one of this account's vaults (#157), and learn whether that lifted a freeze (issue #247).
   *
   * The server refuses one named by a share and one that is not this account's — so the caller's job is
   * to say which refusal came back rather than to decide any of it.
   *
   * **`200`, not `204`** — the change that made this a minor. A client from before it asks for `204`,
   * meets a `200` and reports a removal that succeeded as a failure, which is the worst shape a break
   * can take: the destructive half has already happened.
   */
  deleteVault(vaultId: string, authSecret: string): Promise<{ thawed: boolean; revoked: number }> {
    // The proof rides with the token (D-140): removing a vault is the one act a device may do to a vault
    // other than its own, so the server asks for what only an unlocked device holds.
    return this.json('DELETE', `/vaults/${vaultId}`, { auth_secret: authSecret } satisfies RemoveVaultBody, { expect: [200] });
  }

  /**
   * "My client is the source of truth" (docs/07): hard-destroys the vault's own nodes and
   * bumps the reset epoch, so every other device is answered `410 reset` and resyncs.
   */
  resetVault(vaultId: string): Promise<{ reset_epoch: number; root_node_id: string; removed: number }> {
    return this.json('POST', `/vaults/${vaultId}/reset`);
  }

  /**
   * Deleted nodes that can still be brought back — `deleted_at` with live versions.
   *
   * `total` is the whole trash, not the length of this page: the button that empties it acts
   * on everything, so the sentence it asks has to count everything.
   */
  trash(
    vaultId: string,
    under?: string,
  ): Promise<{ total: number; entries: TrashEntry[] }> {
    const q = under ? `?under=${encodeURIComponent(under)}` : '';
    return this.json('GET', `/vaults/${vaultId}/trash${q}`);
  }

  /**
   * Discard the trash for good — one subtree, or all of it.
   *
   * The only call in this client that makes usage go **down**. `thawed` says whether that
   * was enough to lift an over-quota freeze, which is the answer somebody emptying their
   * trash to make room is actually asking for.
   */
  purgeTrash(vaultId: string, nodeId?: string): Promise<{ purged: number; thawed: boolean }> {
    const path = nodeId
      ? `/vaults/${vaultId}/trash/${encodeURIComponent(nodeId)}`
      : `/vaults/${vaultId}/trash`;
    return this.json('DELETE', path);
  }

  /** One row per revision, newest first. A restore needs one of these `rev`s. */
  versions(vaultId: string, nodeId: string): Promise<{ rev: number; sha256: string; size: number; at: string; author_id: string }[]> {
    return this.json('GET', `/vaults/${vaultId}/versions/${nodeId}`);
  }

  /** Restore = a new write with an old hash (docs/04). `409 name_taken` names the blocker. */
  async restore(vaultId: string, nodeId: string, rev: number): Promise<RestoreResult> {
    const res = await this.send({
      method: 'POST',
      path: `/vaults/${vaultId}/restore`,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ node_id: nodeId, rev } satisfies RestoreVersionBody),
    });
    // A `409 name_taken` is an ordinary refusal: `carries('name_taken')` reads the blocker out of
    // it. This used to rewrite the body into a sentence, which kept the code and lost the field.
    if (res.status !== 200) throw refused(res);
    return JSON.parse(res.text()) as RestoreResult;
  }

  // ---- the tree ----------------------------------------------------------------

  createNode(
    vaultId: string,
    body: CreateNodeBody,
  ): Promise<{ node_id: string; rev: number }> {
    return this.json('POST', `/vaults/${vaultId}/nodes`, body);
  }

  /**
   * The precondition is CONTENT, not a revision (D-52): `rev` moves on a rename too, so using
   * it would make "renamed here, edited there" a conflict between changes that do not
   * overlap. A `409` comes back as a value, because it is the conflict path, not a failure.
   *
   * **Which** 409 is read from the `error` field rather than assumed from the shape. Three
   * refusals share this status — `base_mismatch`, `rev_mismatch` and `share_boundary` — and
   * only the first carries a `sha256`. Today a `PUT` produces only that one, so reading the
   * body positionally would work; when M3 adds shared folders it would silently produce
   * `sha256: undefined` and send the engine to resolve a conflict that is not one.
   */
  async putContent(
    vaultId: string,
    nodeId: string,
    body: PutContentBody,
  ): Promise<{ rev: number } | PutConflict> {
    const res = await this.send({
      method: 'PUT',
      path: `/vaults/${vaultId}/nodes/${nodeId}`,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

    if (res.status === 409) {
      const parsed = JSON.parse(res.text()) as { error?: WriteConflict; sha256?: string; rev?: number };
      if (parsed.error === 'base_mismatch' || parsed.error === 'rev_mismatch' || parsed.error === 'share_boundary') {
        const out: PutConflict = { conflict: parsed.error };
        if (parsed.sha256 !== undefined) out.sha256 = parsed.sha256;
        if (parsed.rev !== undefined) out.rev = parsed.rev;
        return out;
      }
      // A 409 this client does not know is not a conflict it can resolve.
      throw new ApiError(res.status, parsed.error ?? 'unknown_conflict', res.text());
    }

    if (res.status !== 200) throw refused(res);
    return JSON.parse(res.text()) as { rev: number };
  }

  /** Here the revision IS the right precondition: the subject of the operation is the node. */
  deleteNode(vaultId: string, nodeId: string, ifMatchRev: number): Promise<{ rev: number }> {
    return this.json('DELETE', `/vaults/${vaultId}/nodes/${nodeId}`, undefined, {
      headers: { 'if-match': String(ifMatchRev) },
    });
  }

  moveNode(
    vaultId: string,
    nodeId: string,
    ifMatchRev: number,
    body: { parent_id: string; name_enc: string; name_hmac: string; name_key_id: string },
  ): Promise<{ rev: number }> {
    return this.json('POST', `/vaults/${vaultId}/nodes/${nodeId}/move`, body, {
      headers: { 'if-match': String(ifMatchRev) },
    });
  }

  /**
   * The whole tree as it stands, with the cursor it was taken at.
   *
   * A first sync uses this rather than a delta from nothing: the delta describes changes,
   * and a client with no state needs the state. The `snapshot` it returns is the cursor to
   * carry from then on — pinned, so a resync of a large vault cannot lose a change that
   * happened mid-walk or apply it twice (D-24).
   */
  listNodes(vaultId: string): Promise<{ nodes: Change[]; snapshot: string }> {
    return this.json('GET', `/vaults/${vaultId}/list`);
  }

  // ---- delta -------------------------------------------------------------------

  async delta(vaultId: string, cursor?: string, limit?: number): Promise<Delta | CursorRejected | CursorUnverifiable> {
    const q = new URLSearchParams();
    if (cursor) q.set('cursor', cursor);
    if (limit) q.set('limit', String(limit));
    const suffix = q.toString() ? `?${q}` : '';

    const res = await this.send({ method: 'GET', path: `/vaults/${vaultId}/delta${suffix}`, headers: {} });
    if (res.status === 410) {
      return { rejected: true, reason: (JSON.parse(res.text()) as CursorStaleBody).reason };
    }
    if (res.status === 400) {
      // The only 400 this endpoint produces is about the cursor itself (D-100), and the
      // engine has an answer for it. Anything else here would be a defect on one side or
      // the other, and still throws.
      const fault = (parsedBody(res.text()) as Partial<CursorFaultBody>).error;
      if (fault === 'cursor_unverifiable' || fault === 'cursor_wrong_subject') {
        return { unverifiable: true, fault };
      }
    }
    if (res.status !== 200) throw refused(res);
    return JSON.parse(res.text()) as Delta;
  }

  // ---- blobs -------------------------------------------------------------------

  /**
   * Upload a sealed blob, by whichever of the two paths its size calls for (docs/04).
   *
   * There is deliberately no "do you already have this" call before this one (D-46): the
   * server never short-circuits, because answering "already have it" would turn the address
   * into an existence oracle. Sending twice is correct and costs the bytes.
   *
   * A note is a few kilobytes and an attachment is not. One `POST` is right for the first
   * and wrong for the second: a connection that dies at 90% of a large file costs the whole
   * file again, which on a phone is the ordinary case rather than the unlucky one.
   */
  async putBlob(sealed: { sha256: string; bytes: Uint8Array; keyId: string }): Promise<{ sha256: string; size: number }> {
    if (sealed.bytes.length > this.partBytes) return this.putBlobResumable(sealed);

    const q = new URLSearchParams({
      sha256: sealed.sha256,
      size: String(sealed.bytes.length),
      enc_alg: ENC_ALG,
      key_id: sealed.keyId,
    });
    const res = await this.send({
      method: 'POST',
      path: `/blobs?${q}`,
      headers: { 'content-type': 'application/octet-stream' },
      body: sealed.bytes,
      // The metadata timeout would punish a large file on a slow home upload link for a
      // failure it did not have — "still sending" and "server is not there" are not the
      // same thing and must not share a clock.
      timeoutMs: BLOB_TIMEOUT_MS,
    });
    if (res.status !== 201) throw refused(res);
    return JSON.parse(res.text()) as { sha256: string; size: number };
  }

  /**
   * The resumable path: ask what is already there, send what is not, then complete.
   *
   * The first call is `GET /parts`, not the first part. On a first attempt it costs one
   * cheap round trip and answers `{parts: []}`; on a retry it is the entire point, because
   * it turns "upload this 200 MB file again" into "send the four parts that did not land".
   * Making it unconditional keeps one code path where a flag would give two.
   */
  private async putBlobResumable(sealed: { sha256: string; bytes: Uint8Array; keyId: string }): Promise<{ sha256: string; size: number }> {
    const total = sealed.bytes.length;
    const count = Math.ceil(total / this.partBytes);

    const staged = await this.send({
      method: 'GET',
      path: `/blobs/${sealed.sha256}/parts`,
      headers: {},
    });
    if (staged.status !== 200) throw refused(staged);
    const have = new Set((JSON.parse(staged.text()) as { parts: number[] }).parts);

    for (let n = 1; n <= count; n++) {
      if (have.has(n)) continue;
      // Parts are numbered from 1, so part n covers [(n-1)·size, n·size).
      const slice = sealed.bytes.subarray((n - 1) * this.partBytes, Math.min(n * this.partBytes, total));
      const q = new URLSearchParams({ total: String(total), size: String(slice.length) });
      const res = await this.send({
        method: 'PUT',
        path: `/blobs/${sealed.sha256}/parts/${n}?${q}`,
        headers: { 'content-type': 'application/octet-stream' },
        body: slice,
        timeoutMs: BLOB_TIMEOUT_MS,
      });
      if (res.status !== 204) throw refused(res);
    }

    const q = new URLSearchParams({ size: String(total), enc_alg: ENC_ALG, key_id: sealed.keyId });
    const done = await this.send({
      method: 'POST',
      path: `/blobs/${sealed.sha256}/complete?${q}`,
      headers: {},
      timeoutMs: BLOB_TIMEOUT_MS,
    });
    if (done.status !== 201) throw refused(done);
    return JSON.parse(done.text()) as { sha256: string; size: number };
  }

  /**
   * `undefined` for 404, which here means "you hold no live reference to it" (D-20), not "it is gone".
   *
   * **Never asked for whole** (docs/04, issue #549). On Android `requestUrl` carries an answer to the
   * page as one base64 string on a heap of 256 MB, and running out there ends Obsidian: the error is on a
   * thread of the app's own, where nothing here can catch it.
   */
  async getBlob(sha256: string): Promise<Uint8Array | undefined> {
    let whole: Uint8Array | undefined;
    let offset = 0;
    do {
      const res = await this.send({
        method: 'GET',
        path: `/blobs/${sha256}`,
        headers: { range: `bytes=${offset}-${offset + this.partBytes - 1}` },
        timeoutMs: BLOB_TIMEOUT_MS,
      });
      if (res.status === 404) return undefined;
      // `Range` is a request, not an order: something in between may drop it and send everything.
      if (res.status === 200) return res.bytes;
      if (res.status !== 206) throw refused(res);

      const range = res.headers['content-range'];
      const size = whole?.length ?? Number(range?.split('/')[1]);
      const end = offset + res.bytes.length;
      if (res.bytes.length === 0 || end > size || range !== `bytes ${offset}-${end - 1}/${size}`) {
        throw new Error(
          `the server sent the wrong part of a file: asked from byte ${offset}${whole ? ` of ${size}` : ''}, ` +
            `got ${res.bytes.length} bytes marked ${range ? `"${range}"` : 'with no Content-Range'}`,
        );
      }
      // The ordinary note: one part is all of it, and there is nothing to put together.
      if (res.bytes.length === size) return res.bytes;

      whole ??= new Uint8Array(size);
      whole.set(res.bytes, offset);
      offset = end;
    } while (offset < whole.length);
    return whole;
  }

  /**
   * The content keys for these addresses, wrapped to the scopes this caller holds.
   *
   * Batched because applying a delta means opening every file that changed, and one request
   * per note is a round trip per note. An address the caller cannot open is **absent** from
   * the answer rather than an error — the same rule as a blob read (D-20).
   *
   * A **list** per address, carrying the scope each envelope belongs to. One blob can hold
   * envelopes in several scopes — the owner's `KV` and the `KS` of every share that sees it
   * (docs/06) — so keeping only the wrapped key would mean picking one of them by accident.
   * Today a vault has one scope and the list has one entry; the caller still has to say
   * which key it is unwrapping with.
   */
  async blobKeys(vaultId: string, addresses: string[]): Promise<Map<string, Envelope[]>> {
    const answers = await inFlight(inBatches(addresses), (batch) => {
      const q = new URLSearchParams({ sha256: batch.join(',') });
      return this.json<{ keys: NonNullable<Material['blob_envelopes']> }>(
        'GET',
        `/vaults/${vaultId}/blob-keys?${q}`,
      );
    });

    // Merged after, in the order the batches were asked for, so a blob with envelopes in two scopes
    // lists them the same way however the requests happened to finish.
    const byAddress = new Map<string, Envelope[]>();
    for (const out of answers) {
      for (const k of out.keys) {
        const list = byAddress.get(k.sha256) ?? [];
        list.push({ scopeId: k.scope_id, wrappedKey: k.wrapped_key });
        byAddress.set(k.sha256, list);
      }
    }
    return byAddress;
  }

  async hasBlob(sha256: string): Promise<boolean> {
    const res = await this.send({ method: 'HEAD', path: `/blobs/${sha256}`, headers: {} });
    return res.status === 200;
  }

  /**
   * Which of these content tags the vault's own scope already knows, and the address each
   * maps to now.
   *
   * This is what adoption asks BEFORE sealing a file: if the plaintext is already known here,
   * a node can bind to the existing address with no upload and no fresh envelope (docs/04,
   * docs/07). A tag with no match is simply absent from the result — not new content by
   * itself, only "not something this vault has tagged before."
   */
  async dedupLookup(vaultId: string, tags: string[]): Promise<Map<string, string>> {
    const answers = await inFlight(inBatches(tags), (batch) => {
      const q = new URLSearchParams({ tags: batch.join(',') });
      return this.json<{ matches: { content_tag: string; sha256: string }[] }>(
        'GET',
        `/vaults/${vaultId}/dedup?${q}`,
      );
    });

    const found = new Map<string, string>();
    for (const out of answers) for (const m of out.matches) found.set(m.content_tag, m.sha256);
    return found;
  }

  // ---- sharing (docs/05) ---------------------------------------------------------

  /**
   * Open a share over one of this account's own folders.
   *
   * The scope id is the CLIENT's to choose, unlike a vault's, and the asymmetry is forced:
   * the answer carries a share id and nothing else, so a scope the server invented could
   * never be referenced by the `name_key_id` this client is about to write on every
   * interior node.
   */
  createShare(body: CreateShareBody): Promise<{ share_id: string; state: string }> {
    return this.json('POST', '/shares', body, { expect: [201] });
  }

  /** One resumable batch of interior nodes converted to `KS`. */
  prepareShare(shareId: string, items: PrepareItem[]): Promise<void> {
    return this.json('POST', `/shares/${shareId}/prepare`, { items } satisfies PrepareShareBody, { expect: [204] });
  }

  /**
   * Every interior node of a share being prepared, and what each still owes under `KS` — the
   * mirror of `shareReplica`.
   *
   * Asked because the client's tree is not the set: it holds the live head of each file, and
   * activation also wants the trash and every version behind each head.
   */
  preparationOwed(shareId: string): Promise<PreparationEntry[]> {
    return this.json('GET', `/shares/${shareId}/preparation`);
  }

  /** Verify preparation and open the share for invitations. */
  activateShare(shareId: string): Promise<{ state: string }> {
    return this.json('POST', `/shares/${shareId}/activate`);
  }

  /**
   * The recipient's public key, for sealing `KS` to them.
   *
   * An unknown login gets a deterministic FAKE pair rather than a 404 (D-73), so a caller
   * cannot read "no such account" out of it — and must not try.
   */
  recipientPubkey(shareId: string, login: string): Promise<{ user_id: string; pubkey: string }> {
    return this.json('GET', `/shares/${shareId}/recipients/${encodeURIComponent(login)}/pubkey`);
  }

  invite(shareId: string, body: InviteBody): Promise<void> {
    return this.json('POST', `/shares/${shareId}/invite`, body, { expect: [204] });
  }

  /** What this account is in, and what is waiting for it. */
  shares(): Promise<{
    joined: JoinedShare[];
    invitations: { share_id: string; initiator_login: string; invited_at: string }[];
  }> {
    return this.json('GET', '/shares');
  }

  shareMembers(shareId: string): Promise<ShareMember[]> {
    return this.json('GET', `/shares/${shareId}/members`);
  }

  /**
   * Accept, materialising a copy in THIS vault — the one the client runs in, which is why
   * the vault is never asked of the user (AC-Q4).
   */
  joinShare(
    shareId: string,
    body: JoinShareBody,
  ): Promise<{ root_node_id: string }> {
    return this.json('POST', `/shares/${shareId}/join`, body, { expect: [201] });
  }

  declineShare(shareId: string): Promise<void> {
    return this.json('POST', `/shares/${shareId}/decline`, undefined, { expect: [204] });
  }

  /**
   * Withdraw an invitation, or revoke a participant — the server decides which by their
   * state, and says which it was.
   *
   * `ended` travels with a revoke: removing the last participant closes the share for
   * everybody (SH-07), and a caller that could not tell those apart would say "removed" for
   * something that ended the folder's sharing entirely.
   */
  removeMember(shareId: string, userId: string): Promise<{ outcome: 'withdrawn' | 'revoked'; ended?: boolean }> {
    return this.json('DELETE', `/shares/${shareId}/members/${userId}`);
  }

  /** Everything still carrying this share in this vault — what a departure must convert. */
  shareReplica(shareId: string): Promise<ReplicaEntry[]> {
    return this.json('GET', `/shares/${shareId}/replica`);
  }

  /** Stop propagation and begin leaving. `ended` says whether this closed the share for everyone. */
  leaveShare(shareId: string): Promise<{ ended: boolean }> {
    return this.json('POST', `/shares/${shareId}/leave/begin`);
  }

  /** The metadata pass only this device can perform: the replica returns to `KV`. */
  finalizeLeave(shareId: string, nodes: FinalizeNode[]): Promise<void> {
    return this.json('POST', `/shares/${shareId}/finalize-leave`, { nodes } satisfies FinalizeLeaveBody, { expect: [204] });
  }

}

/**
 * A comparison against a code `shared` declares, rather than against a string literal.
 *
 * These are the codes this client acts on — refreshes a token, waits for an approval,
 * surfaces a blocked restore — and a typo in one of them used to be a branch that silently
 * never taken. `RefusalCode` makes it a compile error instead.
 */
const isCode = (value: string | undefined, code: RefusalCode): boolean => value === code;

const errorIs = (text: string, code: RefusalCode): boolean => isCode(parsedBody(text).error, code);

const parsedBody = (text: string): { error?: string; message?: string } => {
  try {
    return JSON.parse(text) as { error?: string; message?: string };
  } catch {
    return {};
  }
};

/**
 * The most informative thing the body actually says.
 *
 * This server's own refusals are `{error: "over_quota"}` and that is the whole answer. But an
 * unhandled exception comes back in Fastify's default shape, where `error` is the generic
 * status name — "Internal Server Error" — and the sentence that identifies the fault is in
 * `message`. Reading only `error` turns every server bug into the same four useless words,
 * which is exactly what it did the first time one appeared.
 */
const errorCode = (text: string): string => {
  const body = parsedBody(text);
  if (body.error && body.error !== 'Internal Server Error') return body.error;
  return body.message ?? body.error ?? (text.slice(0, 200) || 'unknown');
};

/**
 * A response that was not the answer asked for, as the error every caller catches.
 *
 * The body goes in whole, so `carries` can read whatever fields the refusal holds. One
 * spelling for the nine requests that check their own status, where there had been nine.
 */
const refused = (res: HttpResponse): ApiError => new ApiError(res.status, errorCode(res.text()), res.text());
