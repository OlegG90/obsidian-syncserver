/**
 * M1, two-way sync of one vault: push, pull, adopt, delete, and resync after a moved epoch.
 *
 * One pass reconciles, rather than choosing push XOR pull for the whole vault:
 *
 * | Local | Server | Result |
 * |---|---|---|
 * | only local | — | upload — unless the content is already known in this scope, in which case bind to the existing address and send nothing (docs/07, "nearly free") |
 * | — | only server | download |
 * | both, this device already knows the node | ordinary edit: the content precondition decides (D-52) |
 * | both, this device does NOT know the node | **adoption**: matching content binds silently; differing content is a conflict with no common ancestor (docs/07) |
 * | known here, gone from the server | a **delete** — but which side deleted is read from the epoch, below |
 *
 * The last row is the one that cannot be read from the trees alone. The same absence is a
 * deletion on one epoch and a rescue target on another, so before anything is removed the
 * stored cursor is presented to the delta endpoint and its answer decides (D-70, docs/04):
 *
 * - `200` / `journal_ttl` — the server is continuous with what we saw, or ahead of it. A
 *   known node missing from the walk **was** deleted there; the local copy is removed.
 * - `restore` / `cursor_unverifiable` — the server moved backwards, or the cursor cannot be
 *   checked at all. Absence proves nothing: nothing is deleted locally, and what the server
 *   lost is uploaded as new.
 * - `reset` — another device won the vault. Its tree is the truth; local work it does not
 *   hold is quarantined to `_Reset <date>/`, never erased (D-80, docs/07).
 *
 * Local deletes (a synced file gone from disk) push `deleteNode` — safe under every epoch,
 * because the row soft-deletes into the trash and the content survives (docs/03).
 *
 * **Never destroy the last local copy of content before its replacement exists** (issues #239, #242).
 * Three places move bytes about on disk — a remote rename, a conflict, and the quarantine a reset
 * writes — and each is two steps with no transaction around them. Ordered the wrong way round, a failed
 * or interrupted second step leaves the content nowhere: the vault has lost it, and for a rename the
 * NEXT pass reads the vanished path as a deletion and pushes it, taking the file off every other device
 * too. Write the destination first, delete the source after. It is the same rule each time and it is
 * stated here rather than three times, because three copies of a reason drift. The one file deleted with
 * nothing written for it is one the server has too, in the way of a note renamed elsewhere (`leave`).
 *
 * One pass's mutable state is a single `PassContext` built in `sync()` and handed to every
 * helper, so a reused instance starts a fresh pass instead of carrying the last one's
 * fields. Out of scope, deliberately: folder moves are still per-file, and the delta's
 * *pages* are not applied incrementally — the full walk is the data source, the probe is
 * only the provenance check (incremental application is M2).
 */
import type { DeltaEvent } from '@syncserver/shared';
import { resolveContent } from './content.js';
import { treeFrom, type UnreadableFolder } from './tree.js';
import { conflictCopyName } from '../conflict.js';
import type { TreeCache, WalkedTree } from './tree-cache.js';
import { remapState, remapTree } from './remap.js';
import type { ServerNode } from './wire.js';
import type { VaultWire } from './wire.js';
import { isTransient, type Envelope } from '../api/client.js';
import { openBlob, sealBlob } from '../crypto/blob.js';
import { toHex } from '../crypto/bytes.js';
import { decryptName, dedupTagFromHash, nameUnder, unwrapContentKey, wrapContentKey } from '../crypto/scope.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { unsent, type KnownNode, type StateStore, type VaultState } from './state.js';
import { contentStep, decide, type LocalMeta, type SyncPolicy } from './reconcile.js';
import { isSyncable, type VaultAdapter, type VaultFile } from './vault.js';
import { foldersToAsk, isShareRoot, planFolders, removeVanished, type FolderPlanInput } from './folder-plan.js';
import { basePath, folderMoves, parentPath, type FolderMove, type Vanished } from './rename.js';
import { contentScopeFor } from './scopes.js';
import { errorText } from '../error-text.js';
import { VaultScopes } from '../share-keys.js';

export interface SyncReport {
  /**
   * How many local files the engine SAW, after exclusions.
   *
   * Reported because "0 up, 0 down" has more than one cause — nothing changed, or the vault
   * looked empty — and they are indistinguishable without this number.
   */
  scanned: number;
  pushed: { path: string }[];
  pulled: Arrival[];
  /** Local and server agreed already: recorded, nothing moved either way (docs/07). */
  matched: { path: string }[];
  /** Adoption found the same path holding different content on each side (docs/04's naming). */
  conflicts: { path: string; conflictPath: string }[];
  /** Recognised as a move rather than a delete and a create: same node, new place. */
  renamed: { from: string; to: string }[];
  /** Deleted on this device and the delete pushed to the server (which keeps it in trash). */
  deleted: { path: string }[];
  /** Deleted on the server; the local copy was removed. */
  removed: { path: string }[];
  /**
   * A `410 reset` means another device won the vault. Local work that the reset tree does
   * not hold is moved to `_Reset <date>/`, never erased (D-80, docs/07).
   */
  quarantined: { from: string; to: string }[];
  /**
   * What the server says is true of this account right now (docs/04).
   *
   * **States, not a log**: they are recomputed on every delta and repeat until they stop
   * being true, so a device that was offline is told again and one that has caught up is not
   * told at all. The engine does not act on them — an ended share is finalized by a person
   * pressing Leave, and a freeze is lifted by freeing space — it carries them, because the
   * pass is the only moment the client and the server speak without being asked to.
   *
   * They arrived on every delta for months with nobody reading them, which cost the server a
   * query per sync and the person the two facts they most needed: that a share they are in
   * is over, and that their account has stopped accepting anything.
   */
  events: DeltaEvent[];
  /**
   * Paths this device had synced that are no longer on disk, and were neither explained by a
   * rename nor pushed as a delete. Reported, not acted on — a rescan that guesses wrong
   * about a disappearance (a folder not yet mounted) must not delete somebody's work.
   */
  vanished: { path: string }[];
  /**
   * Shared folders this device holds no key for, one entry each (D-115's cousin: a key that
   * has not arrived, not a permission that was refused).
   *
   * **Not an error, and deliberately not part of the pass's mood.** Everything that could
   * sync did; a folder whose key has not reached this device is a state that persists until
   * it does, so letting it dominate would make "up to date" an unreachable answer for as
   * long as the state lasts. It is counted and named, which is what a person can act on —
   * deliver the key, or pair this device — and nothing more.
   */
  unreadable: UnreadableFolder[];
  /** `transient`: the reason ends by itself, so a later pass may not meet it (docs/04). */
  errors: { path: string; message: string; transient?: boolean }[];
}



/**
 * What a caller may ask of one pass.
 *
 * One type rather than the same anonymous shape at five call sites — the command, `syncNow`, the
 * coordinator, `runPass` and here — because they are one option travelling, and five copies drift.
 */
export interface PassOptions {
  /**
   * Read every file, rather than trusting the recorded `mtime`/`size` (issue #237).
   *
   * The way back when a timestamp lied: a restore from backup, `mv -p`, or another tool writing into
   * the vault can leave content changed under an unmoved timestamp, and nothing detects that by
   * construction.
   */
  rescan?: boolean;

  /**
   * How far the walk has got, called after every queue item (#319).
   *
   * `total` is what the pass set out to handle and `done` can pass it: `resolveConflict` pushes the
   * local original back onto the queue, so a pass creates work for itself. Reading that honestly is
   * `pass-progress.ts`'s job, not this one's.
   *
   * **Never awaited and never able to fail a pass.** A surface that throws while redrawing must not
   * cost somebody their upload, so the call is wrapped and a failure is logged and dropped.
   */
  onProgress?(p: { done: number; total: number }): void;
}


/**
 * What the cursor probe says about the server relative to us, and so what an absence means.
 *
 * `reset` is excluded from the flag table because it is not a flag change but a different
 * algorithm (`resyncAfterReset`). The rest differ only in how a missing node is read.
 */
type RemoteEpoch = 'continuous' | 'journal_ttl' | 'restore' | 'reset' | 'unverifiable';

const POLICY: Record<RemoteEpoch, SyncPolicy> = {
  // The walk is current, so a known node missing from it was genuinely deleted.
  continuous: { pushDeletes: true, applyRemoteDeletes: true, preferLocal: false },
  // The journal pruned past our cursor, but the server moved forwards — same reading.
  journal_ttl: { pushDeletes: true, applyRemoteDeletes: true, preferLocal: false },
  // The server went backwards: absence proves nothing, and our copy may be the only one.
  restore: { pushDeletes: false, applyRemoteDeletes: false, preferLocal: true },
  // The cursor cannot be checked at all: resync from empty, deleting nothing (D-100).
  unverifiable: { pushDeletes: false, applyRemoteDeletes: false, preferLocal: true },
  // Not a flag change but a different algorithm (`resyncAfterReset`), so the flags it never
  // reads record its stance — never trust absence, never delete — and the table is total:
  // the per-pass context can always name a policy, whichever epoch decided the pass.
  reset: { pushDeletes: false, applyRemoteDeletes: false, preferLocal: true },
};

/**
 * One file a pass brought down from the server, and what is known about how it came (#447).
 *
 * The optional fields are facts the pass had in hand; a consumer that does not mark anything reads
 * the path and nothing else.
 */
export interface Arrival {
  path: string;
  /** This device had no copy of it when the pass began. */
  isNew?: boolean;
  /** Who wrote the content now there — `null` when the server did not say. */
  authorId?: string | null;
  /** The shared folder it sits in, when it sits in one. */
  shareRoot?: string;
  /** None of that share's files were on this device when the pass began: the pass that joined it. */
  firstFromShare?: boolean;
}

/**
 * Everything one pass mutates, built fresh in `sync()` and handed to every helper.
 *
 * The instance used to carry this state as a dozen `!`-typed fields written in `sync()`,
 * which made stale state type-legal — a `policy` left over from a previous pass after the
 * reset short-circuit — and left "one sync per instance" enforced by discipline alone. With
 * a context, reuse is structurally safe: a second `sync()` builds a second context, and no
 * helper can see state that belongs to another pass. `policy` is always named by the epoch
 * that decided the pass; the reset path simply never reads it.
 */
interface PassContext {
  policy: SyncPolicy;
  tree: Map<string, ServerNode>;
  byNodeId: Map<string, ServerNode>;
  meta: Map<string, LocalMeta>;
  dedup: Map<string, string>;
  vanished: Map<string, Vanished[]>;
  handled: Set<string>;
  queue: VaultFile[];
  rootNodeId: string;
  /** The vault's own key scope — the root default every node inherits until a share overrides it. */
  vaultScopeId: string;
  /**
   * Share id → the scope its interior is named under.
   *
   * Needed because a share root's OWN label is under `KV` (SH-01), so the scope its children
   * belong to cannot be read off it. The server reports the pairing when the vault is
   * opened, which is the only place it exists as one fact.
   */
  shareScopes: Map<string, string>;
  /**
   * Folders whose files crossed a share boundary one by one this pass (#402). The server
   * cannot move the folder itself across, so its files are re-created on the other side and
   * the emptied folder is removed once the walk is done with them.
   */
  crossed: string[];
  /**
   * The paths this device had synced when the pass began — what "new here" is measured against (#447) —
   * and the new names of those renamed elsewhere, as the pass follows them.
   */
  knownBefore: Set<string>;
  /** Share root → whether `knownBefore` held any of its files: asked once per share, not once per file. */
  sharesKnown: Map<string, boolean>;
  /** `state` holds something the store does not yet — see `record`. */
  unrecorded: boolean;
  /** When this pass last put `state` in the store; 0 while it has not. */
  recordedAt: number;
  state: VaultState;
  report: SyncReport;
}

/**
 * How often a running pass may write down what it has done.
 *
 * Not after every file: the state is one document, megabytes of it on a large vault, and a first sync
 * touches every file there is.
 */
export const RECORD_MS = 2_000;

export class SyncEngine {
  constructor(
    private readonly client: VaultWire,
    private readonly vaultId: string,
    /**
     * The vault as it stood when this operation began, and the keys that read it (docs/06).
     *
     * Handed in rather than fetched, and that is the point: `sync` needed it and `readTree`
     * needed it, so a pass asked twice and a single share operation asked five times — every
     * answer describing the same instant. A value the caller opens once is also what lets
     * this class stop knowing how a vault is opened at all.
     *
     * It carries `KV` and the share keys too, because they describe that same instant. They
     * were three constructor arguments assembled by every caller, which is one instant
     * described three times and three chances for the descriptions to disagree.
     */
    private readonly scopes: VaultScopes,
    private readonly vault: VaultAdapter,
    private readonly store: StateStore,
    /** Named in a conflict file's filename (docs/04): `Note (conflict 2026-08-01 laptop).md`. */
    private readonly deviceLabel = 'device',
    /** Synchronise `.obsidian/` configuration — off by default (D-7, docs/01). */
    private readonly syncObsidian = false,
    /**
     * Where the last walked tree is kept, when the caller has somewhere for it to live (issue #252).
     *
     * Optional because the lifetime is the point (docs/06): a caller with nowhere that ends at lock
     * passes nothing and walks every time, which is what every pass did before.
     */
    private readonly cache?: TreeCache,
  ) {}

  /** The scope filter, applied to every direction: scan, pull, and the delete bookkeeping. */
  private readonly scope = (path: string): boolean => isSyncable(path, this.syncObsidian, this.vault.configDir);

  /**
   * Every local file this pass may consider (#304).
   *
   * Two calls because they are two different questions to Obsidian — the file index, and a directory
   * walk it does not cover — and the second is only worth asking when the switch is on. Scope is not
   * decided here: whatever comes back goes through `inScope` with everything else, so turning the
   * switch on widens where files are looked for and the rule still says what travels.
   */
  private async localFiles(): Promise<VaultFile[]> {
    const tracked = await this.vault.list();
    if (!this.syncObsidian) return tracked;
    return [...tracked, ...(await this.vault.listConfig())];
  }

  /**
   * The key for a key scope, resolved by the scope's `key_id`.
   *
   * The strict form, deliberately: every caller of this is about to write something — a name,
   * an hmac, a wrapped content key — and a wrong key there is a wrong value written, not a
   * failure. The one caller that must survive a missing key is the tree read, and it asks
   * `keyIfOpenable` instead.
   */
  private scopeKeyFor(nameKeyId: string | null | undefined): Uint8Array {
    return this.scopes.keyFor(nameKeyId);
  }

  /** `content.ts`, with this engine's key for the scope and its client's upload. */
  private content(plain: Uint8Array, scopeId: string, ctx: PassContext) {
    return resolveContent(plain, { id: scopeId, key: this.scopeKeyFor(scopeId) }, ctx.dedup, (sealed) =>
      this.client.putBlob(sealed),
    );
  }

  /**
   * The dedup tag for bytes that will live in this scope (#376).
   *
   * **The key is the scope's, not the vault's**, and `content.ts` says why: a tag is `HMAC(scope key,
   * plaintext hash)`, so a file inside a share is tagged under `KS` when it is written. Asking under `KV`
   * produced a tag nothing had ever stored, so every file in a shared folder missed and was sealed and
   * uploaded again — and adopting a folder somebody shared paid it once per file.
   *
   * `keyIfOpenable`, because a share whose key has not arrived is a state and not a fault: such a
   * subtree is outside the walk anyway, and a tag under the vault key is an honest "this will match
   * nothing" rather than a throw in the middle of a pass.
   */
  private tagFor(scopeId: string, plainHash: string): string {
    return dedupTagFromHash(this.scopes.keyIfOpenable(scopeId) ?? this.scopes.vaultKey, plainHash);
  }

  /** The scope a node at `path` must be named under — the rule itself is `scopes.ts`. */
  private contentScopeId(ctx: PassContext, path: string): string {
    return scopeAt(ctx.tree, ctx.shareScopes, ctx.vaultScopeId, path);
  }

  async sync(opts: PassOptions = {}): Promise<SyncReport> {
    const report: SyncReport = {
      scanned: 0, pushed: [], pulled: [], matched: [], conflicts: [], renamed: [],
      deleted: [], removed: [], quarantined: [], vanished: [], unreadable: [], errors: [], events: [],
    };
    const state = await this.store.load();

    const vaultScopeId = this.scopes.vaultScopeId;
    const rootNodeId = this.scopes.opened.root_node_id;
    const shareScopes = this.scopes.shareScopes();

    // Provenance before a byte moves: present the stored cursor, and let its answer decide
    // what a missing node means (D-70). The pages themselves are re-read through the walk —
    // the probe is the check, not the data.
    const probe = state.cursor
      ? await this.probeEpoch(state.cursor)
      : { epoch: 'continuous' as const, events: [], quiet: false };
    const epoch: RemoteEpoch = probe.epoch;
    report.events = probe.events;

    /**
     * The tree, walked or remembered (issue #252).
     *
     * Reused only when **both halves of what a walk depends on** are unchanged: the server has said, in
     * the probe already made, that no node has moved since this cursor, and this device reads names with
     * the same keys it did then. The second is not decoration — a path exists only once every name above
     * it is opened, and share membership travels as events rather than journal changes, so a key that
     * arrived would otherwise leave the share hidden behind a tree remembered from before it. Anything
     * else, and any epoch that is not continuous, walks again.
     *
     * A pass with no cache (a test, a share operation) simply walks, which is what every pass did before.
     */
    const remembered = this.rememberedTree(state.cursor, probe);
    const walked = remembered ?? { ...(await this.readServerTree(rootNodeId)), scopes: this.scopes.fingerprint() };
    if (!remembered) this.cache?.put(walked);
    const { tree, cursor, unreadable, orphans, unplaced } = walked;
    const byNodeId = new Map<string, ServerNode>();
    for (const n of tree.values()) byNodeId.set(n.nodeId, n);

    // **A node the server holds under a deleted folder is nobody's to decide here** (#432). It is left
    // out of the tree, which on its own would read a copy this device synced as "deleted on the
    // server" and remove it, or its absence here as "deleted on this device" and push that. Neither
    // is known, so its copy is frozen by the same rule as an unreadable share, and the pass says so.
    const orphaned = new Set(orphans);
    const stranded = new Set(
      Object.entries(state.nodes)
        .filter(([, known]) => orphaned.has(known.nodeId))
        .map(([path]) => path),
    );
    for (const path of stranded) {
      report.errors.push({
        path,
        message: 'on the server this sits under a folder that was deleted, so it is left alone here until that folder is restored from the trash',
      });
    }
    if (orphans.length > stranded.size) {
      report.errors.push({
        path: '',
        message: `${orphans.length - stranded.size} item(s) on the server sit under a folder that was deleted; they are left out of this vault until that folder is restored`,
      });
    }

    /**
     * In scope for this pass: syncable, and not inside a shared folder we cannot read.
     *
     * The second half is not a preference. A folder whose interior was skipped is absent from
     * the tree, and absent from the tree means "the server has never heard of this" — which
     * the walk answers by uploading. Under `KV`, into the vault's own scope. That is a share's
     * contents silently converted into ordinary notes, so the exclusion is the same rule as
     * `.obsidian/`: out of scope, in both directions, for as long as it stays unreadable.
     */
    const inScope = (path: string): boolean =>
      this.scope(path) &&
      !unreadable.some((u) => path === u.path || path.startsWith(`${u.path}/`)) &&
      !stranded.has(path);

    report.unreadable = unreadable;

    const local = (await this.localFiles()).filter((f) => inScope(f.path));
    report.scanned = local.length;

    // Read once, hash, tag — and let the bytes go. Holding every file in memory at once is
    // the thing docs/02 rules out; re-reading a handful of them a second time, just before
    // an actual upload, costs I/O this trades for that.
    //
    // **The skip hint** — docs/04 "What the client reads before it decides anything" states the rule and
    // why a timestamp is only ever a hint (issue #237). What is here is the one thing the rule does not
    // say: the epochs it is turned off for are read out of `POLICY` rather than listed again, so "is
    // the server's word trustworthy here" has one answer in this file instead of two that can drift.
    const trustHints = !opts.rescan && !POLICY[epoch].preferLocal;

    /** Which scope a file's bytes are sealed under, read off the walked tree (`scopes.ts`). */
    const scopeOf = (path: string): string => scopeAt(tree, shareScopes, vaultScopeId, path);

    const meta = new Map<string, LocalMeta>();
    for (const f of local) {
      const known = state.nodes[f.path];
      if (trustHints && known?.mtime === f.mtime && known?.size === f.size) {
        meta.set(f.path, {
          plainHash: known.plainHash,
          tag: this.tagFor(scopeOf(f.path), known.plainHash),
          mtime: f.mtime,
          size: f.size,
        });
        continue;
      }
      meta.set(f.path, await this.hashAndTag(f, scopeOf(f.path)));
    }
    /**
     * **Only for the files whose reconciliation could consult it** (issue #250).
     *
     * The map is read in exactly three places, and two of them cannot be reached by a file that is
     * unchanged on both sides:
     *
     * - `reconcileLocal`'s adoption branch, which needs `!known || known.nodeId !== onServer.nodeId` —
     *   a node this device has not synced, or one deleted and recreated under a new id;
     * - `resolveContent`, on the way to an upload, which a file with nothing to push never reaches;
     * - `resyncAfterReset`, under an epoch where hints are not trusted anyway, so every file was read
     *   and every tag computed.
     *
     * So a path whose stored entry names **the same node and the same address** as the walked tree goes
     * down the known-node branch, finds nothing changed on either side and returns — without ever
     * asking the map. Its tag is a question with a predetermined answer, and on a vault nobody has
     * touched that is every file: the ask disappears entirely rather than shrinking, which is what
     * #237 wanted and #250 could not safely do until the lookups were measured.
     *
     * The tag is still **computed** for everything — it costs an HMAC over a hash already in hand, and
     * `meta` is what the rest of the pass reads. What changes is what travels.
     */
    const mightNeedATag = (path: string, m: LocalMeta): boolean => {
      const known = state.nodes[path];
      const onServer = tree.get(path);
      return !(known && onServer && known.nodeId === onServer.nodeId && known.address === onServer.address
        && known.plainHash === m.plainHash);
    };
    const asking = [...new Set([...meta].filter(([p, m]) => mightNeedATag(p, m)).map(([, m]) => m.tag))];
    const dedup = await this.client.dedupLookup(this.vaultId, asking);

    const here = new Set(local.map((f) => f.path));

    const ctx: PassContext = {
      policy: POLICY[epoch],
      tree, byNodeId, meta, dedup,
      state, report, rootNodeId, vaultScopeId,
      shareScopes,
      vanished: new Map(), handled: new Set(), queue: [], crossed: [], knownBefore: new Set(Object.keys(state.nodes)), sharesKnown: new Map(),
      unrecorded: false, recordedAt: 0,
    };

    if (epoch === 'reset') {
      await this.resyncAfterReset(local, ctx);
      ctx.state.cursor = cursor;
      await this.store.save(ctx.state);
      return ctx.report;
    }

    // Ahead of the first entry this pass may record, never behind it (docs/04): an entry newer than its
    // cursor would hide from the next pass that the server has gone back past it. Under any other policy
    // nothing is recorded before the end, and the cursor has the same word to keep until then.
    if (ctx.policy.preferLocal) this.noteWhatWentBack(ctx, unplaced);
    else ctx.state.cursor = cursor;

    // Paths this device had synced and can no longer find. A rename shows up as exactly this
    // plus a new path holding the same bytes, and the pairing has to be decided BEFORE the
    // walk creates a second node for the new one.
    for (const [path, known] of Object.entries(ctx.state.nodes)) {
      // Out of scope paths are frozen, not vanished: turning the `.obsidian/` switch off
      // must not read "still on the server, not on disk" as a deletion to push. They stay
      // in state so flipping the switch back on resumes them as ordinary files. An
      // unreadable share is frozen for exactly the same reason and by the same rule — when
      // its key arrives, the files resume as themselves rather than as a pile of deletes.
      if (!inScope(path)) continue;
      if (here.has(path)) continue;
      const list = ctx.vanished.get(known.plainHash) ?? [];
      list.push({ path, nodeId: known.nodeId, rev: known.rev, address: known.address, wentBackTo: known.wentBackTo });
      ctx.vanished.set(known.plainHash, list);
    }

    // Shallowest first, so a folder exists before the file that lives in it. A FIFO queue
    // rather than one static pass: a conflict file created mid-walk is pushed onto the end
    // and uploaded in this same pass, not left for the next click. Its folder is always
    // already there — it lands beside the file it came from, which this loop has by then
    // already ensured a parent for.
    ctx.queue = [...local].sort((a, b) => depth(a.path) - depth(b.path));

    // A folder renamed is ONE move of the folder node, not a move per child. Detect the
    // whole-folder case before the per-file walk, so the children are not moved individually
    // and the empty source folder does not linger on the server.
    await this.moveRenamedFolders(local, here, ctx);
    await this.record(ctx);

    while (ctx.queue.length) {
      const file = ctx.queue.shift()!;
      ctx.handled.add(file.path);
      const known = ctx.state.nodes[file.path];
      try {
        await this.reconcileLocal(file, ctx);
      } catch (e) {
        ctx.report.errors.push(failure(file.path, e));
      }
      // Every entry is replaced whole, so a different object is a file this pass did something about.
      if (ctx.state.nodes[file.path] !== known) ctx.unrecorded = true;
      await this.record(ctx);
      // After the file, including after a failed one: progress is how far the walk has got, not how
      // much of it went well, and a pass that stalled its counter on the first error would look
      // wedged exactly when somebody is watching to find out whether it is.
      this.report(opts.onProgress, ctx.handled.size, local.length);
    }

    // Whatever the walk did not claim as a rename source is a file this device deleted.
    // Pushing the delete is safe: the row soft-deletes into the trash and the content
    // survives (docs/03). The only thing that stops us is an epoch that makes the absence
    // unreadable — under a restore we cannot tell "deleted" from "never arrived".
    for (const list of ctx.vanished.values()) {
      for (const v of list) {
        ctx.handled.add(v.path);
        // **A node the server shows somewhere else was renamed there, not deleted here** (#418).
        // Somebody moved it before this device heard, and this device's copy under the old path is
        // what went — as a rename of its own would, had it matched, or as a delete of a path that
        // no longer exists. Deleting by node id would take the file from everybody, and its history
        // with it. It comes down under the name it has now.
        const movedThere = ctx.byNodeId.get(v.nodeId);
        if (movedThere && movedThere.path !== v.path) {
          // Its own entry only: a note renamed elsewhere may have been followed to this path since.
          if (ctx.state.nodes[v.path]?.nodeId === v.nodeId) delete ctx.state.nodes[v.path];
          continue;
        }
        if (!ctx.policy.pushDeletes) {
          delete ctx.state.nodes[v.path];
          continue;
        }
        await this.pushDelete(v, ctx);
      }
    }
    await this.removeCrossedFolders(ctx);
    await this.removeDeletedFolders(ctx, inScope);

    // What is left: server files no local copy ever stood in for. Ordinary pull.
    const serverOnly = [...ctx.tree.values()].filter((n) => n.isFile && n.address && this.scope(n.path) && !ctx.handled.has(n.path));
    await this.pull(serverOnly, ctx);

    ctx.state.cursor = cursor;
    await this.store.save(ctx.state);
    return ctx.report;
  }

  /**
   * Write down which files the server went back on, before anything is done about them (#540).
   *
   * Written, and not only acted on: the epoch is heard of once. What this pass fails to send is met by an
   * ordinary one, which has nothing but the state to tell it that the server's older text, or a node's
   * absence, is not news. Every entry is asked, those this pass cannot reach included — a share whose key
   * is missing today is read by some later pass — and for those the listing still says what is there.
   */
  private noteWhatWentBack(ctx: PassContext, unplaced: ReadonlyMap<string, string>): void {
    for (const [path, known] of Object.entries(ctx.state.nodes)) {
      const now = ctx.byNodeId.get(known.nodeId)?.address ?? unplaced.get(known.nodeId) ?? null;
      const { nodeId, rev, plainHash, address } = known;
      // Without a hint, so that the entry is looked at again and the mark goes once it is settled.
      if (now !== address) ctx.state.nodes[path] = { nodeId, rev, plainHash, address, wentBackTo: now };
      else delete known.wentBackTo;
    }
  }

  /**
   * The tree walked at this cursor, if the probe says nothing has moved since and this device reads
   * names with the same keys it did then — the one condition a pass and `readTree` both reuse on
   * (#252). A quiet probe is always a continuous one, so the epoch needs no second look.
   */
  private rememberedTree(cursor: string | undefined, probe: { quiet: boolean }): WalkedTree | undefined {
    return probe.quiet && cursor ? this.cache?.get({ cursor, scopes: this.scopes.fingerprint() }) : undefined;
  }

  /**
   * The one question the delta endpoint is asked: can this cursor still be answered, and if
   * not, why. `limit: 1` because we are after the verdict, not the page.
   *
   * A cursor this server cannot verify is one of the three answers `delta` declares, not an
   * exception to be caught by status (D-100). For the client that `400` is a refusal; for the
   * engine it is a policy — resync from an empty cursor, deleting nothing — and a policy
   * belongs on the type, where the next consumer of `VaultWire` can see it.
   */
  private async probeEpoch(cursor: string): Promise<{ epoch: RemoteEpoch; events: DeltaEvent[]; quiet: boolean }> {
    const res = await this.client.delta(this.vaultId, cursor, 1);
    if ('rejected' in res) return { epoch: res.reason, events: [], quiet: false };
    if ('unverifiable' in res) return { epoch: 'unverifiable', events: [], quiet: false };
    // The probe asks for one page and reads none of it — except these two. The account states
    // ride on every delta answer by design, so the call that is already being made is where
    // they are collected; asking again would be a second request for a field this one had.
    //
    // `quiet` is the other thing the answer already contains: an empty page with nothing after it
    // means no node has been written, moved or removed since this cursor — so the tree cannot have
    // changed either, which is what lets the last walk be reused (issue #252, `tree-cache.ts`).
    return { epoch: 'continuous', events: res.events, quiet: res.changes.length === 0 && !res.has_more };
  }

  /**
   * Put what the pass has done so far in the store, at most every `RECORD_MS` (docs/04, issue #533).
   *
   * **Not while the local copy is preferred.** There a known file that differs from the server's is
   * pushed over it, so an entry recorded by a pass that never finished would let the next one, still
   * under that policy, write over what another device has put there since.
   *
   * A failure is not the pass's: the save at its end is the one that has to succeed, and it reports.
   */
  private async record(ctx: PassContext): Promise<void> {
    if (ctx.policy.preferLocal || !ctx.unrecorded || Date.now() - ctx.recordedAt < RECORD_MS) return;
    ctx.unrecorded = false;
    ctx.recordedAt = Date.now();
    try {
      await this.store.save(ctx.state);
    } catch (e) {
      console.error('SyncServer: could not record a pass under way', e);
    }
  }

  /**
   * Tell a listener how far the walk is, and let nothing it does matter to the pass.
   *
   * Synchronous by design: awaiting a surface would put a redraw between two files and make the
   * walk's pace depend on how fast something paints.
   */
  private report(onProgress: PassOptions['onProgress'], done: number, total: number): void {
    if (!onProgress) return;
    try {
      onProgress({ done, total });
    } catch (e) {
      console.error('SyncServer: a progress listener failed', e);
    }
  }

  /**
   * The server's tree as paths, for a caller that is not a sync.
   *
   * Sharing a folder needs exactly this and nothing else about the engine: a share is
   * rooted at a node id, and node ids are what this class spends its pass resolving paths
   * to. Exposed rather than copied — a second implementation of "decrypt every name and
   * rebuild the paths" would be a second thing to get wrong about scopes.
   */
  async readTree(): Promise<Map<string, ServerNode>> {
    const rootNodeId = this.scopes.opened.root_node_id;

    /**
     * **Ask before walking** (issue #260). A sync leaves the tree it walked where this can find it, and
     * since #238 a sync happens whenever the vault settles — so on the press that opens a sharing
     * screen, a current tree usually exists already. What it costs to find out is one small request
     * against the cursor; what it saves is 313 KB and a decryption per name.
     *
     * The condition is the sync's, and it has to be: same cursor, same scopes, and the server saying no
     * node has changed since. Anything else walks. **A stale tree here is worse than a slow screen** —
     * this is what a person is about to share *from*, and a folder that has moved or gone would be
     * offered as if it were still there.
     *
     * The probe's `events` are dropped rather than reported: an account state riding on this answer has
     * no surface here, and inventing one would put a sync's notice on a sharing screen. Nothing is lost
     * that was not already — before this, no probe was made at all.
     */
    const state = await this.store.load();
    if (state.cursor && this.cache) {
      const remembered = this.rememberedTree(state.cursor, await this.probeEpoch(state.cursor));
      if (remembered) return remembered.tree;
    }

    /**
     * **It reads the cache and never writes it**, which is not an omission.
     *
     * The cache is keyed by the cursor a tree was walked at, and that key works because a *pass* ends by
     * saving its walk's cursor into the state — so the next reader looks up exactly what was stored.
     * `readTree` saves no state. A tree it walked would be filed under a snapshot newer than the one the
     * state holds, and then two things go wrong at once: nothing would ever look that key up, and the
     * entry a pass had left under the state's cursor would have been overwritten — so the next sync,
     * which was going to skip its walk, would do a full one instead. A share operation between two
     * syncs would have made the second slower.
     *
     * Being a consumer and not a producer removes the whole question.
     */
    const { tree } = await this.readServerTree(rootNodeId);
    return tree;
  }

  /**
   * Every node the server holds, as paths — skipping any subtree this device cannot read.
   *
   * The server holds `parent_id` and an encrypted name and nothing else — it has no paths at
   * all (docs/03) — so a path exists only once a client has decrypted every name on the way
   * down. `list` returns nodes shallowest-first, which is what makes one pass enough.
   *
   * **The one read that must survive a missing key.** Every other use of a scope key is about
   * to write something, so a missing key there is a defect worth refusing. This one is a
   * listing, and refusing it stopped the entire pass — before a report existed, from the only
   * one of nine such call sites with no `try` around it. A share whose key has not reached
   * this device is a state, not a fault: the client drops such scopes deliberately, and this
   * is where that decision is either kept or quietly broken.
   *
   * **The skip is transitive, and it has to be.** A path is built from its parent's path, so
   * a skipped folder whose children were kept would put those children at the vault root.
   * The listing arrives parents-first, so remembering which ids were skipped is enough.
   *
   * `unreadable` travels back with the tree because the local side needs it: a subtree that
   * is simply absent from the tree reads as "files the server has never heard of", which the
   * walk would upload — the contents of an unreadable share, re-uploaded as ordinary notes
   * under `KV`. The prefix is the skipped node's PARENT, which is the share's root: a root's
   * own label is under `KV` (SH-01), so its path is readable even when its interior is not,
   * and one key covers a whole share, so every child of that root is unreadable together.
   */
  private async readServerTree(rootNodeId: string): Promise<Omit<WalkedTree, 'scopes'>> {
    const res = await this.client.listNodes(this.vaultId);
    return { ...treeFrom(res.nodes, rootNodeId, this.scopes), cursor: res.snapshot };
  }

  // ---- one local file -----------------------------------------------------------

  /**
   * One local file: ask `reconcile.ts` what should happen, then do it.
   *
   * The choosing moved out (#309) and what is left is the doing — which is the half that needs a
   * vault, a client and a state file, and the half no test could reach around. The `switch` is
   * exhaustive over `Decision`, so a new outcome added there fails to compile here rather than
   * falling quietly through to nothing.
   *
   * The queue is the same FIFO `sync()` is draining — a conflict resolution pushes the local
   * original onto it as a brand new file to upload.
   */
  private async reconcileLocal(file: VaultFile, ctx: PassContext): Promise<void> {
    // A conflict file born during this same pass has no pre-pass entry; compute it now.
    const m = ctx.meta.get(file.path) ?? (await this.hashAndTag(file, this.contentScopeId(ctx, file.path)));

    const decision = decide({
      meta: m,
      known: ctx.state.nodes[file.path],
      onServer: ctx.tree.get(file.path),
      byNodeId: ctx.byNodeId,
      dedup: ctx.dedup,
      vanished: ctx.vanished,
      tree: ctx.tree,
      policy: ctx.policy,
    });

    switch (decision.kind) {
      case 'nothing':
        return;

      case 'refresh-hint':
        // Content identical but the timestamp moved — record it so the next pass skips the read.
        ctx.state.nodes[file.path] = { ...ctx.state.nodes[file.path]!, ...SyncEngine.hintFrom(m), wentBackTo: undefined };
        return;

      case 'pull':
        await this.pull([decision.node], ctx);
        return;

      case 'push-edit':
        // **Local moved — alone, or with the server.** Both go through the same PUT: the
        // precondition is what decides which it was, and the server is a better arbiter of that
        // than a client comparing two hashes it fetched a moment ago. If they diverged, the 409
        // comes back and `pushEdit` writes the conflict file (docs/04).
        await this.pushEdit(file, m, decision.known, decision.onServer, ctx);
        return;

      case 'adopt':
        ctx.state.nodes[file.path] = {
          nodeId: decision.onServer.nodeId,
          rev: decision.onServer.rev,
          plainHash: m.plainHash,
          address: decision.onServer.address!,
          ...SyncEngine.hintFrom(m),
        };
        ctx.report.matched.push({ path: file.path });
        return;

      case 'conflict':
        await this.resolveConflict(file, decision.onServer, ctx);
        return;

      case 'remote-rename':
        await this.applyRemoteRename(file, m, decision.known, decision.movedTo, ctx);
        return;

      case 'remove-local':
        await this.vault.delete(file.path);
        delete ctx.state.nodes[file.path];
        ctx.report.removed.push({ path: file.path });
        return;

      case 'push-move':
        // **Consumed here, not in `decide`** — a second file with these bytes must not claim the
        // same source, and a decision that mutated its own input could not be asked twice.
        ctx.vanished.delete(m.plainHash);
        await this.pushMove(file, m, decision.source, ctx);
        return;

      case 'push-new':
        await this.pushNew(file, m, ctx);
        return;
    }
  }

  /**
   * The skip hint for a file the pre-pass measured — `list()` gave the timestamp, the read gave the size.
   *
   * Written as a call at each of the five sites that record a node, rather than two more fields spelled
   * into five object literals, because the **source** of a hint is the thing this has twice got wrong:
   * once by inventing it, once by copying it from the wrong path. Two sources, two names — this one and
   * `hintFor` below — so a reader sees which is which without checking where `m` came from.
   */
  private static hintFrom(m: LocalMeta): { mtime: number; size: number } {
    return { mtime: m.mtime, size: m.size };
  }

  /**
   * The skip hint for a file **this device just wrote**, taken from the vault rather than guessed.
   *
   * The engine does not choose a written file's timestamp — the editor stamps it — so the only honest
   * hint is the one the vault reports afterwards (issue #237, `VaultAdapter.stat`). A missing answer is
   * not an error: the entry simply carries no hint and the next pass reads the file once, which is what
   * every entry written before hints existed does.
   */
  private async hintFor(path: string): Promise<{ mtime?: number; size?: number }> {
    return (await this.vault.stat(path)) ?? {};
  }

  /**
   * Read one file and describe it, for a path the pre-pass did not cover.
   *
   * **Takes the `VaultFile`, not the path**, because the `mtime` it records has to be the vault's own —
   * the number `list()` will report on the next pass — and not `Date.now()`, which nothing will ever
   * report again (#237). A hint that cannot match is worse than no hint: it says a file was checked.
   */
  private async hashAndTag(file: VaultFile, scopeId: string): Promise<LocalMeta> {
    const bytes = await this.vault.read(file.path);
    // Hashed once: the tag is keyed over that same hash, so it is derived from it rather than
    // hashing the bytes a second time.
    const plainHash = toHex(sha256(bytes));
    return {
      plainHash,
      tag: this.tagFor(scopeId, plainHash),
      mtime: file.mtime,
      size: bytes.length,
    };
  }

  /**
   * A folder renamed is ONE move of the folder node, not a move per child.
   *
   * The per-file rename heuristic would move each child individually, which is correct but
   * leaves the empty source folder node behind on the server. Here the whole folder moves:
   * the children vanish under `V/…` and reappear, with identical content, under `N/…`, and
   * `V` is a folder node the server actually has.
   *
   * Deliberately strict — it fires only when **every** child of `V` reappears under the
   * **same** new parent `N` with the same relative path and the same hash, `N` does not
   * already exist on the server, and the parent chain of `N` is already there. Any of those
   * failing — a child edited during the move, a child scattered somewhere else, a folder
   * moved into a folder that is itself new — falls through to the per-file walk, which is
   * conservative by construction (docs/04).
   */
  private async moveRenamedFolders(local: VaultFile[], here: Set<string>, ctx: PassContext): Promise<void> {
    // Every condition that decides what happens to a folder lives in `rename.ts` and
    // `folder-plan.ts`. What is left here is what only this class can do: ask the vault which
    // folders are still there, name a folder under the right scope, call the server, and repair
    // the walk's own view of the tree afterwards.
    const input: FolderPlanInput = {
      vanished: ctx.vanished,
      tree: ctx.tree,
      byNodeId: ctx.byNodeId,
      here,
      queue: ctx.queue.map((f) => f.path),
      known: { has: (path) => Boolean(ctx.state.nodes[path]) },
      shareScopes: ctx.shareScopes,
    };
    const found = folderMoves(ctx.vanished, ctx.tree, ctx.meta, here);
    const onDisk = new Map<string, boolean>();
    for (const path of foldersToAsk(found, input)) onDisk.set(path, await this.vault.folderExists(path));
    const { moves: plan, held, restored, vanished, queue } = planFolders(found, input, onDisk);

    ctx.vanished = vanished;
    const walking = new Set(queue);
    ctx.queue = ctx.queue.filter((f) => walking.has(f.path));
    for (const hold of held) {
      for (const v of hold.claimed) ctx.handled.add(v.path);
      for (const path of hold.outOfWalk) ctx.handled.add(path);
      ctx.report.errors.push({
        path: hold.root,
        message: hold.mergeInto
          ? `there is already a folder “${hold.mergeInto}” on the server, and a shared folder cannot be merged into one — nothing about it was sent. Move it back, or give it a name that is free there.`
          : 'this shared folder is gone from here and it is not clear where to — nothing about it was sent. Rename it back, or rename it with nothing else changed inside it. To stop sharing it, use Leave in the Sharing section.',
      });
    }
    for (const back of restored) {
      for (const v of back.files) delete ctx.state.nodes[v.path];
      ctx.report.errors.push({
        path: back.root,
        message:
          'this shared folder was deleted here, and deleting it would have deleted its files for everybody in the share — so they were put back. To stop sharing it, leave the share first (Sharing section); after that the folder is yours to delete.',
      });
    }

    for (const move of plan) {
      if (this.crossesShare(ctx, move.from, move.to)) {
        if (isShareRoot(ctx.tree.get(move.from)!, ctx.shareScopes)) {
          // A share ROOT going into another share. Shares do not nest, and the per-file way
          // round would empty the share for everybody in it to fill the other one: refused,
          // and nothing is touched until the folder is moved back.
          this.holdBack(move, ctx);
          ctx.report.errors.push({ path: move.to, message: 'a shared folder cannot be moved into another shared folder — move it back' });
          continue;
        }
        // The server refuses a folder moved across the boundary (docs/04). Each file crosses on
        // its own in the walk — re-created under the destination's key, the source deleted —
        // and the emptied folder goes afterwards.
        ctx.crossed.push(move.from);
        continue;
      }
      const name = basePath(move.to);
      const destParent = move.to ? parentPath(move.to) : '';
      const destParentId = destParent ? ctx.tree.get(destParent)!.nodeId : ctx.rootNodeId;
      try {
        if (move.replaces) {
          // The leftover goes first: two live folders cannot share a name under one parent.
          await this.client.deleteNode(this.vaultId, move.replaces.nodeId, move.replaces.rev);
          ctx.tree.delete(move.to);
          ctx.byNodeId.delete(move.replaces.nodeId);
        }
        // The moved folder's new name is named under the destination parent's scope.
        const nameScopeId = this.contentScopeId(ctx, move.to);
        const out = await this.client.moveNode(this.vaultId, move.nodeId, move.rev, {
          parent_id: destParentId,
          ...nameUnder(this.scopeKeyFor(nameScopeId), nameScopeId, name),
        });
        ctx.tree = remapTree(ctx.tree, move.from, move.to, out.rev);
        ctx.state.nodes = remapState(ctx.state.nodes, move.from, move.to);
        ctx.unrecorded = true;
        for (const child of move.children) {
          ctx.vanished.delete(child.hash);
          ctx.handled.add(child.to);
        }
        ctx.handled.add(move.to);
        // The moved files' local copies were handled in this pass — do not upload them.
        for (const f of local) {
          if (f.path.startsWith(`${move.to}/`)) ctx.handled.add(f.path);
        }
        ctx.report.renamed.push({ from: move.from, to: move.to });
      } catch (e) {
        // A refused move is not a failure we can resolve here: report it, touch nothing, and
        // let the next pass retry. Left to the walk, the children would fall through to a move
        // each, and whatever that refused came back from the server as a second copy (#402).
        this.holdBack(move, ctx);
        ctx.report.errors.push(failure(move.from, e));
      }
    }
  }

  /**
   * Leave a folder move exactly as it was: nothing uploaded, nothing deleted, nothing pulled.
   *
   * The state still records the old paths, so the next pass sees the same move and tries again.
   * Without this the pass would do the worst of both — the source, no longer on disk and not
   * deleted, is pulled back down as a server-only file, and the destination is uploaded as a
   * new one: two folders where there was one (#402).
   */
  private holdBack(move: Pick<FolderMove, 'from' | 'to' | 'children'>, ctx: PassContext): void {
    const claimed = new Set(
      move.children.flatMap((child) => (ctx.vanished.get(child.hash) ?? []).filter((v) => v.path.startsWith(`${move.from}/`))),
    );
    for (const v of claimed) ctx.handled.add(v.path);
    removeVanished(ctx.vanished, claimed);
    // Out of the walk, not merely marked: the walk decides every file it is handed, and a file
    // at a path the server has never seen is decided as new.
    const inside = (f: VaultFile): boolean => f.path.startsWith(`${move.to}/`);
    for (const f of ctx.queue) if (inside(f)) ctx.handled.add(f.path);
    ctx.queue = ctx.queue.filter((f) => !inside(f));
  }

  /**
   * Whether moving a node from `from` to `to` crosses a share boundary — the one move the server
   * refuses (docs/04). The boundary lies between the two PARENTS, which is what the scope a name
   * lives under reads: a share root renamed among its holder's own folders crosses nothing (#401).
   */
  private crossesShare(ctx: PassContext, from: string, to: string): boolean {
    return this.contentScopeId(ctx, from) !== this.contentScopeId(ctx, to);
  }

  /**
   * Folders deleted here, deleted on the server too (#413).
   *
   * Deletions used to reach the server for files only: the vanished set is built from files, and a
   * folder is never in it. So deleting a folder left its node behind, empty and invisible on every
   * device — and still holding its name, which is what turned a later move onto that name into a
   * merge (#412).
   *
   * A folder goes when **all** of these hold, deepest first so a nest of them goes in one pass:
   *
   * - nothing is left under it on the server — files first, by the walk above; a folder that still
   *   holds something is not this function's to remove;
   * - it is **not here**, not even empty: Obsidian keeps empty folders, and one somebody just made
   *   is not deleted;
   * - it is in scope, as the walk's own deletions are — `.obsidian/` with the switch off, or a share
   *   whose key has not arrived, is somebody else's business;
   * - it is not a **share root**: removing that is leaving the share, which has its own flow, and
   *   the server refuses it anyway. An interior folder of a share goes like any other, and that
   *   reaches everybody in it — which is what deleting a folder inside a shared folder means;
   * - deletions are being pushed at all: under a restore, an absence proves nothing.
   */
  private async removeDeletedFolders(ctx: PassContext, inScope: (path: string) => boolean): Promise<void> {
    if (!ctx.policy.pushDeletes) return;
    const folders = [...ctx.tree]
      .filter(([path, n]) => !n.isFile && inScope(path) && !isShareRoot(n, ctx.shareScopes))
      .map(([path]) => path)
      .sort((a, b) => depth(b) - depth(a));
    for (const path of folders) {
      const folder = ctx.tree.get(path);
      if (!folder || [...ctx.tree.keys()].some((p) => p.startsWith(`${path}/`))) continue;
      if (await this.vault.folderExists(path)) continue;
      try {
        await this.client.deleteNode(this.vaultId, folder.nodeId, folder.rev);
        ctx.tree.delete(path);
        ctx.byNodeId.delete(folder.nodeId);
        ctx.report.deleted.push({ path });
      } catch (e) {
        ctx.report.errors.push(failure(path, e));
      }
    }
  }

  /** The folders a crossing emptied, removed once nothing of theirs is left on the server (#402). */
  private async removeCrossedFolders(ctx: PassContext): Promise<void> {
    // Deepest first, and only a folder the walk really emptied: one with anything still under it
    // — a file whose crossing failed, a subfolder — stays, because deleting a folder deletes
    // what is in it.
    for (const path of [...ctx.crossed].sort((a, b) => depth(b) - depth(a))) {
      const folder = ctx.tree.get(path);
      if (!folder || [...ctx.tree.keys()].some((p) => p.startsWith(`${path}/`))) continue;
      try {
        await this.client.deleteNode(this.vaultId, folder.nodeId, folder.rev);
        ctx.tree.delete(path);
        ctx.byNodeId.delete(folder.nodeId);
      } catch (e) {
        ctx.report.errors.push(failure(path, e));
      }
    }
  }


  /**
   * A move, not a delete and a create.
   *
   * The node keeps its id, so its **history follows it** — `versions` is keyed by `node_id`
   * and knows nothing about names (docs/04). Recreating it would strand every earlier
   * revision under a node the vault no longer shows.
   *
   * `If-Match` on the revision, because here placement really is the subject of the write:
   * unlike content, where `rev` moving on a rename would make an unrelated edit a conflict.
   */
  private async pushMove(file: VaultFile, m: LocalMeta, source: Vanished, ctx: PassContext): Promise<void> {
    const parentId = await this.ensureFolders(file.path, ctx);
    // Where the node is NOW, which is not where this device left it when somebody renamed it in
    // the meantime (#418). The move goes to the node as it stands — its revision, its place — and
    // this device's name wins, as the later of two renames does on a single device.
    const current = ctx.byNodeId.get(source.nodeId);
    const from = current?.path ?? source.path;

    // Across a share boundary a move is not a move: the server refuses it, because the two
    // sides are different keys (docs/04). What the protocol asks instead is a copy under the
    // destination's key and a delete of the source — the file leaves the share for everybody
    // in it, or joins it, which is what moving it there means (#402).
    if (this.crossesShare(ctx, from, file.path)) {
      await this.pushNew(file, m, ctx);
      await this.pushDelete(source, ctx);
      return;
    }

    const name = basePath(file.path);
    // The moved node's new name is named under the scope of its destination folder.
    const nameScopeId = this.contentScopeId(ctx, file.path);
    const nameKey = this.scopeKeyFor(nameScopeId);

    let out: { rev: number };
    try {
      out = await this.client.moveNode(this.vaultId, source.nodeId, current?.rev ?? source.rev, {
        parent_id: parentId,
        ...nameUnder(nameKey, nameScopeId, name),
      });
    } catch (e) {
      // The source is no longer a candidate for deletion (the caller took it), and it is not
      // on disk: left alone, the pull at the end of this pass would bring it back as a
      // server-only file, and the next pass would upload the destination as an unrelated copy
      // (#402). Claimed instead, with the state untouched, so the next pass sees the same move.
      ctx.handled.add(source.path);
      throw e;
    }

    delete ctx.state.nodes[source.path];
    const known: KnownNode = { nodeId: source.nodeId, rev: out.rev, plainHash: m.plainHash, address: source.address, wentBackTo: source.wentBackTo };
    const owed = source.wentBackTo !== undefined;
    ctx.state.nodes[file.path] = owed ? known : { ...known, ...SyncEngine.hintFrom(m) };

    // The tree follows, so the pull at the end of the pass does not see the old path as a
    // server-only node and fetch a file that has just moved. Only this node's own entries: the
    // old path may already hold somebody else's file.
    if (ctx.tree.get(source.path)?.nodeId === source.nodeId) ctx.tree.delete(source.path);
    if (ctx.tree.get(from)?.nodeId === source.nodeId) ctx.tree.delete(from);
    ctx.byNodeId.set(source.nodeId, { ...ctx.byNodeId.get(source.nodeId)!, path: file.path, parentId });
    ctx.tree.set(file.path, {
      nodeId: source.nodeId,
      parentId,
      path: file.path,
      rev: out.rev,
      address: source.address,
      isFile: true,
      nameKeyId: nameScopeId,
    });

    ctx.report.renamed.push({ from, to: file.path });
    // The server went back on its text: the name has been sent, and the text still is to be.
    if (owed) await this.pushEdit(file, m, known, ctx.tree.get(file.path)!, ctx);
  }

  /**
   * Seal-or-bind, then PUT with the content precondition (D-52).
   *
   * The base is **the version this device last synchronised** — `known.address` — and not
   * whatever the server holds at this instant. Sending the server its own current address
   * would make the precondition a tautology: it could never fail, and D-52's entire job is to
   * fail when somebody else has written in the meantime.
   *
   * So a `409 base_mismatch` here is not an error to report; it is the answer arriving.
   * docs/04 gives the two branches, and the first one matters more than it looks: if the
   * server's content is what this device was about to write, two devices simply reached the
   * same text independently — very common, editing frontmatter back and forth — and calling
   * that a conflict would bury the user in files for nothing.
   */
  private async pushEdit(file: VaultFile, m: LocalMeta, known: Pick<KnownNode, 'address' | 'wentBackTo'> | undefined, onServer: ServerNode, ctx: PassContext): Promise<void> {
    const plain = await this.vault.read(file.path);
    // The edited content lives under the node's scope — the vault's, or a share's for a
    // node inside a shared folder — so its envelope and tag go to that scope, not a fixed one.
    const scopeId = this.contentScopeId(ctx, file.path);
    const { sha256: address, material } = await this.content(plain, scopeId, ctx);

    const out = await this.client.putContent(this.vaultId, onServer.nodeId, {
      sha256: address,
      size: plain.length,
      mtime: new Date(file.mtime).toISOString(),
      // After a restore the base is what the server went back to, so our newer copy lands on top of it
      // instead of bouncing off a base it never had — and still bounces off what was written since.
      base_sha256: known?.wentBackTo ?? known?.address ?? onServer.address,
      ...material,
    });

    if ('conflict' in out) {
      if (out.conflict !== 'base_mismatch') {
        // rev_mismatch or share_boundary: not about content, and not something a conflict
        // file would resolve.
        ctx.report.errors.push({ path: file.path, message: `refused: ${out.conflict}` });
        return;
      }

      const current: ServerNode = { ...onServer, address: out.sha256 ?? onServer.address, rev: out.rev ?? onServer.rev };
      const serverPlain = await this.fetchPlain(current, ctx);

      // Whether this is a conflict at all is `resolveConflict`'s question, and it is asked there for
      // every caller rather than here for one: the server's bytes are fetched, and identical content —
      // which two devices reach constantly, editing frontmatter back and forth — binds instead.
      // Otherwise both sides moved from a common base, and the resolution is adoption's: the server
      // version takes the path, this device's work survives beside it.
      await this.resolveConflict(file, current, ctx, serverPlain);
      return;
    }

    ctx.state.nodes[file.path] = { nodeId: onServer.nodeId, rev: out.rev, plainHash: m.plainHash, address, ...SyncEngine.hintFrom(m) };
    ctx.report.pushed.push({ path: file.path });
  }

  /** A path with no node on the server at all: create one, folders and all. */
  private async pushNew(file: VaultFile, m: LocalMeta, ctx: PassContext): Promise<void> {
    const plain = await this.vault.read(file.path);
    const scopeId = this.contentScopeId(ctx, file.path);
    const { sha256: address, material } = await this.content(plain, scopeId, ctx);
    const parentId = await this.ensureFolders(file.path, ctx);
    const name = basePath(file.path);
    const nameKey = this.scopeKeyFor(scopeId);

    const created = await this.client.createNode(this.vaultId, {
      parent_id: parentId,
      type: 'file',
      sha256: address,
      size: plain.length,
      mtime: new Date(file.mtime).toISOString(),
      ...nameUnder(nameKey, scopeId, name),
      ...material,
    });
    ctx.state.nodes[file.path] = { nodeId: created.node_id, rev: created.rev, plainHash: m.plainHash, address, ...SyncEngine.hintFrom(m) };
    ctx.tree.set(file.path, { nodeId: created.node_id, parentId, path: file.path, rev: created.rev, address, isFile: true, nameKeyId: scopeId });
    ctx.byNodeId.set(created.node_id, ctx.tree.get(file.path)!);
    ctx.report.pushed.push({ path: file.path });
  }

  /**
   * No common ancestor (docs/07): the server version becomes the file at this path, and the
   * local original is kept, never silently discarded. The conflict file is queued so it
   * uploads in the same pass — it is an ordinary new file the moment it exists.
   */
  private async resolveConflict(
    file: VaultFile,
    onServer: ServerNode,
    ctx: PassContext,
    /** Already fetched by the caller that had to read it to decide this was a conflict at all. */
    fetched?: Uint8Array,
  ): Promise<void> {
    const serverPlain = fetched ?? (await this.fetchPlain(onServer, ctx));
    const localPlain = await this.vault.read(file.path);

    // **Identical content is not a conflict, whatever led here.** Every caller reaches this with a
    // reason to believe the two sides diverged, and one of those reasons is not proof: the adoption
    // branch compares the address a dedup tag answers with against the node's, and one tag can
    // legitimately answer with an address that is not this node's. The account holds that plaintext
    // more than once — `KC` is random, and files pushed in a single pass cannot see each other's
    // addresses, because the lookup is made once before the walk. Eleven identical `CLAUDE.md` files
    // created together therefore sit at eleven addresses, and the map holds one.
    //
    // The comparison lives here rather than in the caller that lacks it, because this is the one place
    // a conflict file is ever written and the bytes are already in hand. A rule each caller had to
    // remember is one a new caller will not.
    const localHash = toHex(sha256(localPlain));
    const serverHash = toHex(sha256(serverPlain));
    if (localHash === serverHash) {
      ctx.state.nodes[file.path] = {
        nodeId: onServer.nodeId,
        rev: onServer.rev,
        plainHash: localHash,
        address: onServer.address!,
        ...(await this.hintFor(file.path)),
      };
      ctx.report.matched.push({ path: file.path });
      return;
    }

    // The same ordering rule (#242), and it reads inverted here because the *destination* is the
    // conflict copy: `localPlain` exists nowhere but memory, so overwriting the path first and failing
    // second would lose this device's edits while the report below still claimed a copy had been made.
    const conflictPath = await this.writeCopy(file.path, localPlain);
    await this.vault.write(file.path, serverPlain);

    ctx.state.nodes[file.path] = {
      nodeId: onServer.nodeId,
      rev: onServer.rev,
      plainHash: serverHash,
      address: onServer.address!,
      ...(await this.hintFor(file.path)),
    };
    await this.sendCopy(file.path, conflictPath, localPlain.length, ctx);
  }

  /**
   * Put a conflict copy of `note` on disk, under a name nothing else has.
   *
   * The name carries the date and the device, so a second conflict in a day lands on the first one's copy —
   * which is ordinary content by then, and in one pass may not have been sent yet. The second is numbered,
   * unless it is the same text.
   */
  private async writeCopy(note: string, bytes: Uint8Array): Promise<string> {
    const plainHash = toHex(sha256(bytes));
    for (let n = 1; ; n++) {
      const path = conflictCopyName(note, n === 1 ? this.deviceLabel : `${this.deviceLabel} ${n}`);
      if (!(await this.vault.stat(path))) {
        await this.vault.write(path, bytes);
        return path;
      }
      if (toHex(sha256(await this.vault.read(path))) === plainHash) return path;
    }
  }

  /** A conflict copy is on disk: say so, and upload it. */
  private async sendCopy(path: string, conflictPath: string, size: number, ctx: PassContext): Promise<void> {
    ctx.report.conflicts.push({ path, conflictPath });
    // The conflict copy is uploaded later in this same pass, and it is a file the vault now holds — so
    // it joins the queue described the way `list()` would have described it, not the way this device
    // imagined it.
    const copy = await this.vault.stat(conflictPath);
    ctx.queue.push({ path: conflictPath, mtime: copy?.mtime ?? Date.now(), size: copy?.size ?? size });
  }

  /** The server's own bytes for a node, opened with the content key its envelope carries. */
  private async fetchPlain(node: ServerNode, ctx: PassContext): Promise<Uint8Array> {
    if (!node.address) throw new Error('a folder has no content — this is a bug if it happens');
    return this.openNode(node, await this.client.blobKeys(this.vaultId, [node.address]), ctx);
  }

  /**
   * One node's bytes, given the envelopes already fetched for it.
   *
   * The node's content is sealed under the scope it is named in, and its envelope carries the
   * content key wrapped to that scope. One reading of that rule for a single conflicted file and
   * for a whole pull, which used to spell it out twice.
   */
  private async openNode(node: ServerNode, envelopes: Map<string, Envelope[]>, ctx: PassContext): Promise<Uint8Array> {
    const scopeId = node.nameKeyId ?? ctx.vaultScopeId;
    const envelope = envelopes.get(node.address!)?.find((e) => e.scopeId === scopeId);
    if (!envelope) throw new Error(`no content-key envelope under the node's scope (${scopeId})`);

    const ciphertext = await this.client.getBlob(node.address!);
    if (!ciphertext) throw new Error('the server holds no bytes at that address');
    return openBlob(unwrapContentKey(this.scopeKeyFor(scopeId), envelope.wrappedKey), ciphertext);
  }

  // ---- delete ---------------------------------------------------------------------

  /**
   * A synced file gone from disk is pushed as a delete — by node id, and with the revision
   * the walk just saw. The row soft-deletes into the trash, so a wrong call is recoverable;
   * the precondition is what stops a delete racing a write from winning.
   */
  private async pushDelete(v: Vanished, ctx: PassContext): Promise<void> {
    const onServer = ctx.byNodeId.get(v.nodeId);
    // Gone from the server too — another device deleted it first. Nothing to push.
    if (!onServer) {
      delete ctx.state.nodes[v.path];
      return;
    }
    try {
      await this.client.deleteNode(this.vaultId, v.nodeId, onServer.rev);
      ctx.tree.delete(onServer.path);
      ctx.byNodeId.delete(v.nodeId);
      delete ctx.state.nodes[v.path];
      ctx.report.deleted.push({ path: v.path });
    } catch (e) {
      ctx.report.errors.push(failure(v.path, e));
    }
  }

  // ---- remote rename (the node's id moved; only its path changed) ------------------

  /**
   * The server renamed a node we know: the id we track now lives at a different path. The
   * local file follows it, and if we had edits in hand they go up against the moved node —
   * by node id, not by path, so a rename and an edit never collide into a conflict (D-52).
   * An edit made there along with the rename comes down in the same pass.
   */
  private async applyRemoteRename(
    file: VaultFile,
    m: LocalMeta,
    known: KnownNode,
    movedTo: ServerNode,
    ctx: PassContext,
    /** The renames being followed right now, when this one is being followed to free a name for another. */
    following: ReadonlySet<string> = new Set(),
  ): Promise<void> {
    // Where case does not count, a change of it lands on the file itself and there is nothing in the way;
    // a vault that lists both names says it does.
    const inPlace = file.path.toLowerCase() === movedTo.path.toLowerCase() && !ctx.meta.has(movedTo.path);
    if (!inPlace && !(await this.freeName(file, known, movedTo, m, new Set([...following, file.path]), ctx))) return;

    // Measured again, because `m` is from before the walk: an edit saved since then is in the bytes about
    // to move, and neither the hint nor the pull below may take it for text already synchronised.
    const plain = await this.vault.read(file.path);
    const moved: LocalMeta = { ...m, plainHash: toHex(sha256(plain)), size: plain.length };

    if (inPlace) {
      // **Only the letter case changed** (#421). Where case does not count, the new name IS the
      // old file: writing it lands in the file, and deleting the old name then removes it — and
      // the next pass, finding a synced file gone, deletes it for every device. Renamed in place.
      await this.vault.rename(file.path, movedTo.path);
    } else {
      // Destination first, source after — the ordering rule at the top of this file (#239).
      await this.vault.write(movedTo.path, plain, file.mtime);
      await this.vault.delete(file.path);
    }

    delete ctx.state.nodes[file.path];
    // **What was last synchronised, not what is on disk or on the server now** (#537): an edit either
    // side still owes is dealt with below, and until that succeeds the state has to go on saying so. The
    // edit's own hash here would make a refused upload look finished to every later pass; the server's
    // new address would let the next write over an edit nobody here has seen.
    //
    // The hint is the vault's word on a file this device wrote a moment ago, not `m`, which describes the
    // old path. With an edit in hand there is none: it would match, and the next pass would not read.
    ctx.state.nodes[movedTo.path] = {
      nodeId: known.nodeId, rev: movedTo.rev, plainHash: known.plainHash, address: known.address, wentBackTo: known.wentBackTo,
      ...(unsent(known, moved.plainHash) ? {} : await this.hintFor(movedTo.path)),
    };
    ctx.handled.add(movedTo.path);
    // Its old name is empty here now, so a note the server has put there since may come down.
    ctx.handled.delete(file.path);
    // This device had the file, under another name: new text for it is a change, not an arrival (#447).
    ctx.knownBefore.add(movedTo.path);
    ctx.report.renamed.push({ from: file.path, to: movedTo.path });

    // The content is a separate question from the name, and the same one as for a file that stayed put.
    const step = contentStep(known, moved.plainHash, movedTo.address);
    if (step === 'push-edit') {
      await this.pushEdit({ path: movedTo.path, mtime: file.mtime, size: moved.size }, moved, known, movedTo, ctx);
    } else if (step === 'pull') {
      await this.pull([movedTo], ctx);
    }
  }

  /**
   * Empty the name a renamed note is about to take (#539), and say whether the note still has to go there.
   *
   * Whatever is there is settled first, because the write that follows replaces it. A note that was itself
   * renamed goes on to its own new name, with any edit it carries. Anything else leaves, and is kept as a
   * conflict copy unless the server has those very bytes.
   */
  private async freeName(
    file: VaultFile,
    coming: KnownNode,
    target: ServerNode,
    m: LocalMeta,
    following: ReadonlySet<string>,
    ctx: PassContext,
  ): Promise<boolean> {
    const there = await this.vault.stat(target.path);
    if (!there) return true;
    // The vault may answer for a name spelled in other case, and what is recorded is under its own.
    const lower = target.path.toLowerCase();
    const path = ctx.meta.has(target.path) ? target.path : ([...ctx.meta.keys()].find((p) => p.toLowerCase() === lower) ?? target.path);
    const known = ctx.state.nodes[path];
    const plainHash = toHex(sha256(await this.vault.read(path)));

    if (known?.nodeId === coming.nodeId) {
      // The very note that is coming: settled there already, earlier in this pass or in one that did not
      // get to remove the old name. Written over only if nothing has been typed into it since; otherwise
      // that is the note, and the file under the old name is what has to leave.
      if (!unsent(known, plainHash)) return true;
      await this.leave(file.path, target.path, coming, plainHash, ctx);
      return false;
    }

    // Out of the walk: its turn is now, and what the walk would find here later is another note.
    ctx.queue = ctx.queue.filter((f) => f.path !== path);
    ctx.handled.add(path);

    // The incoming note's own text, or what the server has under this name: no copy is needed of it, and it
    // is not an edit of whatever note is recorded here — `decide` says how that comes about.
    const tag = this.tagFor(this.contentScopeId(ctx, target.path), plainHash);
    const itsText = plainHash === m.plainHash || ctx.dedup.get(tag) === target.address;

    const onServer = known && ctx.byNodeId.get(known.nodeId);
    if (!itsText && onServer && onServer.path !== path && !following.has(path)) {
      const occupant: VaultFile = { path, ...there };
      try {
        const meta = ctx.meta.get(path) ?? (await this.hashAndTag(occupant, this.contentScopeId(ctx, path)));
        await this.applyRemoteRename(occupant, meta, known, onServer, ctx, following);
      } catch (e) {
        // An upload refused after the file had moved is that note's news, and the name is free.
        if (await this.vault.stat(path)) throw e;
        ctx.report.errors.push(failure(path, e));
      }
      // The names may have gone round in a circle, and the last of them taken this file's place: what was
      // here is on the server or in a copy, and the note comes down under its new name with everything
      // else this device lacks.
      return ctx.state.nodes[file.path]?.nodeId === coming.nodeId;
    }

    // Named for the note it is a version of, which may be under another name by now.
    const kept = await this.leave(path, onServer?.path ?? target.path, known, itsText ? plainHash : undefined, ctx);
    if (known && !onServer && !kept) ctx.report.removed.push({ path });
    return true;
  }

  /**
   * Take a file off its path, keeping a conflict copy of `note` unless its text is safe without one: it is
   * what this device last synchronised and the server has not gone back on, or it is `safe`.
   */
  private async leave(path: string, note: string, known: KnownNode | undefined, safe: string | undefined, ctx: PassContext): Promise<boolean> {
    const bytes = await this.vault.read(path);
    const plainHash = toHex(sha256(bytes));
    const keep = plainHash !== safe && (!known || unsent(known, plainHash));
    const copy = keep ? await this.writeCopy(note, bytes) : undefined;
    await this.vault.delete(path);
    delete ctx.state.nodes[path];
    if (copy) await this.sendCopy(note, copy, bytes.length, ctx);
    return keep;
  }

  // ---- resync after a reset ---------------------------------------------------------

  /**
   * A `410 reset` means another device declared itself the source of truth and re-uploaded
   * the vault with new node ids. Its tree is the truth now. Local content the new tree holds
   * rebinds nearly free (the blobs are already on the server), and everything it does NOT
   * hold is moved to `_Reset <date>/` — quarantined, never erased (D-80, docs/07).
   */
  private async resyncAfterReset(local: VaultFile[], ctx: PassContext): Promise<void> {
    const quarantineRoot = `_Reset ${new Date().toISOString().slice(0, 10)}`;
    ctx.state.nodes = {};
    ctx.handled = new Set();

    for (const file of local) {
      ctx.handled.add(file.path);
      const m = ctx.meta.get(file.path)!;
      const onServer = ctx.tree.get(file.path);
      try {
        if (onServer && ctx.dedup.get(m.tag) === onServer.address) {
          // Same plaintext at the same path in the winning tree: rebind, nothing moves.
          ctx.state.nodes[file.path] = { nodeId: onServer.nodeId, rev: onServer.rev, plainHash: m.plainHash, address: onServer.address!, ...SyncEngine.hintFrom(m) };
          ctx.report.matched.push({ path: file.path });
          continue;
        }
        // Displaced. The local copy is kept, out of sync's reach.
        const dest = `${quarantineRoot}/${file.path}`;
        const bytes = await this.vault.read(file.path);
        await this.vault.write(dest, bytes, file.mtime);
        await this.vault.delete(file.path);
        ctx.report.quarantined.push({ from: file.path, to: dest });
        // If the winning tree has its own file at this path, it now comes down.
        if (onServer && onServer.isFile) await this.pull([onServer], ctx);
      } catch (e) {
        ctx.report.errors.push(failure(file.path, e));
      }
    }

    // What the winning tree holds that we never had.
    const serverOnly = [...ctx.tree.values()].filter((n) => n.isFile && n.address && this.scope(n.path) && !ctx.handled.has(n.path));
    await this.pull(serverOnly, ctx);
  }

  // ---- pull -------------------------------------------------------------------------

  private async pull(nodes: ServerNode[], ctx: PassContext): Promise<void> {
    // One request for every envelope, not one per file: applying a delta means opening
    // everything that changed, and a round trip per note is what makes a first sync feel
    // broken on a home connection.
    const envelopes = await this.client.blobKeys(this.vaultId, nodes.map((n) => n.address!));

    for (const node of nodes) {
      try {
        const plain = await this.openNode(node, envelopes, ctx);
        await this.vault.write(node.path, plain);

        ctx.state.nodes[node.path] = {
          nodeId: node.nodeId, rev: node.rev, plainHash: toHex(sha256(plain)), address: node.address!,
          ...(await this.hintFor(node.path)),
        };
        ctx.report.pulled.push(this.arrival(node, ctx));
        ctx.unrecorded = true;
      } catch (e) {
        ctx.report.errors.push(failure(node.path, e));
      }
      await this.record(ctx);
    }
  }

  /**
   * What a pulled file is, for whoever marks what arrived (#447): whether this device had it, who
   * wrote it, and which shared folder it is in.
   *
   * `firstFromShare` is the join: a share none of whose files this device had when the pass began.
   * Everything in it is new here, and saying so file by file would bury the one fact that matters —
   * that the folder arrived.
   */
  private arrival(node: ServerNode, ctx: PassContext): Arrival {
    const base = { path: node.path, isNew: !ctx.knownBefore.has(node.path), authorId: node.authorId ?? null };
    const parts = node.path.split('/');
    for (let i = 1; i < parts.length; i++) {
      const folder = parts.slice(0, i).join('/');
      const at = ctx.tree.get(folder);
      if (!at || at.isFile || !isShareRoot(at, ctx.shareScopes)) continue;
      let known = ctx.sharesKnown.get(folder);
      if (known === undefined) {
        known = false;
        for (const p of ctx.knownBefore) if (p.startsWith(`${folder}/`)) known = true;
        ctx.sharesKnown.set(folder, known);
      }
      return { ...base, shareRoot: folder, firstFromShare: !known };
    }
    return base;
  }

  /** Every folder on the way to a file, created once and remembered in the tree we are holding. */
  private async ensureFolders(filePath: string, ctx: PassContext): Promise<string> {
    const parts = filePath.split('/').slice(0, -1);
    let parentId = ctx.rootNodeId;
    let sofar = '';

    for (const part of parts) {
      sofar = sofar ? `${sofar}/${part}` : part;
      const existing = ctx.tree.get(sofar);
      if (existing) {
        parentId = existing.nodeId;
        continue;
      }
      // A folder is named under its own parent's scope, so a folder inside a shared folder
      // is itself named under the share's `KS` (SH-28).
      const scopeId = this.contentScopeId(ctx, sofar);
      const scopeKey = this.scopeKeyFor(scopeId);
      const created = await this.client.createNode(this.vaultId, {
        parent_id: parentId,
        type: 'folder',
        mtime: new Date().toISOString(),
        ...nameUnder(scopeKey, scopeId, part),
      });
      ctx.tree.set(sofar, { nodeId: created.node_id, parentId, path: sofar, rev: created.rev, address: null, isFile: false, nameKeyId: scopeId });
      ctx.byNodeId.set(created.node_id, ctx.tree.get(sofar)!);
      parentId = created.node_id;
    }

    return parentId;
  }
}

const depth = (path: string): number => path.split('/').length;

/** A caught failure as the report carries it. */
const failure = (path: string, e: unknown): SyncReport['errors'][number] => ({
  path,
  message: errorText(e),
  ...(isTransient(e) ? { transient: true } : {}),
});

/** The scope a node at `path` is named under, read off a tree — the rule itself is `scopes.ts`. */
const scopeAt = (tree: ReadonlyMap<string, ServerNode>, shareScopes: ReadonlyMap<string, string>, vaultScopeId: string, path: string): string => {
  const parent = parentPath(path);
  return contentScopeFor(parent ? tree.get(parent) : undefined, shareScopes, vaultScopeId);
};
