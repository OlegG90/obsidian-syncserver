# 08 — Backup and restore

How to copy and restore the server so that recovery does not cost more than the failure did.

The subject is cross-cutting on purpose: it concerns two stores, the garbage collector, the delta cursor
and client behaviour at once. Split across those documents, the mistakes would sit on the seams.

## What is backed up

| What | Where | Without it |
|---|---|---|
| metadata | PostgreSQL | the whole tree, rights, history, accounting |
| content | blob store (filesystem or S3) | the files themselves |
| configuration | compose file, environment, TLS | access and startup |

**There are no encryption keys in the backup** — they were never on the server (E2EE always, AC-08). That is both a
strength and a limit: an administrator cannot recover the data of a user who forgot their passphrase. Nobody
can. A user who still remembers it needs no administrator — recovery ([07](07-onboarding.md)) returns the
account to a device that holds nothing at all.

## One state, not two copies

> **New writes are refused for the duration of the backup, the database is dumped first and the blobs
> are copied second, and only then is the window closed** (D-114). Both halves are normative: the window,
> and the order inside it.

Ordering the legs is not enough, and taking blobs first is the **dangerous** order. The invariant it leans
on is true ("a blob is uploaded before the node that references it") and does not say what it appears to
say: it constrains the order of two events, not their position relative to the blob snapshot. A file created
between the snapshot and the dump has its blob uploaded *after* the snapshot, so the dump references a blob
the copy does not hold. Every file created inside the backup window is exactly that case.

The failure is silent in the worst way: the restore completes, the tree is intact, the file is in it — and
it cannot be opened. Nobody finds out at restore time. Someone opens an old note months later.

A **true** freeze would remove the question: both legs would then describe the same instant and the order
between them would stop mattering. That is not what this server holds, and the difference is the whole
rule. A write that has already passed the check goes on to commit — the window turns *new* writes away,
it does not reach into the ones in flight — so the two legs describe two slightly different instants no
matter what, and only one order is safe.

**What the window refuses is content, not sessions** (D-142). Three routes write only device rows — who is
signed in, and when a device was last seen — and pass: `POST /auth/refresh`, `POST /auth/login` and
`POST /auth/console`. A refused refresh is a device that cannot **read** for the rest of the backup once its
access token expires, and a refused sign-in keeps the operator out of the console that would say why writes
are being turned away. What they write is what any request after the window writes: a row the copy does not
hold. A restore therefore loses at most a newer `last_seen_at`, or a refresh token issued after the dump —
and a device holding one of those signs in again.

Everything else that writes is refused, and these by decision rather than by default:

- **pairing** — beginning, approving and claiming write a device and the seed envelope sealed to it. A
  device waiting for its claim reads `backup_in_progress` as *not yet*, exactly like `not_approved`, and
  keeps asking: the pairing outlasts the window instead of being abandoned in it;
- **verifying a copy** — it walks every blob address of a copy while another copy is being written, and
  the answer would describe neither moment cleanly. The button says the server is being backed up; pressed
  again afterwards, it answers.

**Starting a backup** passes the window only to be refused by its own route: `409 backup_in_progress`,
at once ([11](11-management-console.md)). The window's `503` says to try the write again shortly, which is
the wrong advice for a second backup, and one code under two statuses is a code a client cannot read.

> **The database is dumped first and the blobs are copied second** (D-114). That makes the blob copy a
> *superset* of what the dump references: surplus blobs are harmless and the collector removes them,
> while dangling references are neither. Blobs-first is safe only under a lock held across the whole
> dump, which is the thing the window was chosen to avoid. Written this way round because the intuitive
> order is the wrong one, and because it is what an operator improvising under pressure will reach for.
>
> `freeze` is deliberately not the word for it. That one belongs to the quota state (SH-20), and one word
> for both would make every sentence naming it ambiguous — hence `window_opened_at` / `window_closed_at`.

`backup_runs` records the window alongside both legs, and `CHECK`s reject a run with a leg outside it —
or a blob leg the database leg did not precede. An operator who dumps outside the window "just this once",
or in the intuitive order, produces a copy that restores cleanly and is missing files, and nothing about
the run would otherwise say so.

The PostgreSQL snapshot must be **transactionally consistent** (`pg_dump`, or a volume snapshot with
fsync); otherwise the invariant "node, journal and version are written together" breaks. The window does
not replace this: it makes the two *stores* agree, not the tables inside one of them.

The garbage collector must not run inside the window either, and it is not enough to schedule it elsewhere
and hope: it runs on an interval from process start, so "elsewhere" drifts. **It takes a session-scoped
advisory lock under key `0x53594E43` for the duration of a pass, and skips the pass when it cannot get
it.** So the backup takes the same lock, in one psql session held open across the whole window:

```sql
SELECT pg_advisory_lock(0x53594E43);   -- blocks until a pass in progress finishes
-- take the dump and copy the blobs here
SELECT pg_advisory_unlock(0x53594E43);
```

The blocking form matters: it waits for a pass already running, so the window is clean from the moment the
lock is granted rather than from the moment it was asked for. The same lock is what keeps two server
processes against one database from collecting at once.

> The quarantine (7 days) would cover an overlap if a run drifted, and eventually will. **It does not exist
> yet** — M0 removes an unreferenced blob on the pass that finds it, so the lock is the whole protection,
> not a second line of it.

## A restore sends the server back in time

This is the hard part, and it is not about the data — it is about the clients.

```mermaid
flowchart TD
    R["Server restored<br/>from yesterday's copy"] --> E["restore_epoch += 1"]
    E --> C["A client arrives with<br/>a cursor from another epoch"]
    C --> G["410 reason=restore"]
    G --> S["Full resync,<br/>WITHOUT applying deletions"]
    S --> U["Local files missing on the server<br/>are uploaded as new"]

    classDef default fill:#3b4252,stroke:#7b88a1,color:#eceff4;
    classDef accent fill:#3b5a82,stroke:#88c0d0,color:#eceff4;
    classDef warn fill:#5c4a1f,stroke:#d8b45a,color:#eceff4;
    classDef ok fill:#2f5a4f,stroke:#8fbcbb,color:#eceff4;
    class E accent;
    class G warn;
    class U ok;
```

**Without an epoch the outcome is worse than "nothing arrives".** After a restore `head_rev` is lower than
the cursors clients already hold, so the same revision numbers are **reused for different content**. The
client believes it is current and diverges from the server permanently, silently.

So `server_meta.restore_epoch` is raised on every restore and travels inside the opaque cursor. A cursor
from a foreign epoch gets `410` and a full resync — the same machinery as an expired journal, with one
extra field.

**Raised, not incremented.** The epoch in the restored database is whatever it was when the copy was taken,
which may be several restores behind. `+ 1` on that value can produce an epoch the server has already
issued cursors under: those cursors then look current again, and every reason the epoch exists evaporates.
The rule is `max(state file, restored database) + 1`. The trigger only guarantees the number never goes
*down* — it cannot know that a legal-looking increase is a repeat.

There are two epochs: this one (server-wide), and `vaults.reset_epoch` (per vault) for the "my client is the source of truth" reset
(see [07](07-onboarding.md)). Distinguishing them is mandatory, because the required client behaviour is
opposite. **Both may only increase**, enforced by a trigger: a lowered epoch makes stale cursors look
current again, disabling the protection exactly when it is needed most.

> **A resync after a `restore_epoch` change does not apply deletions.** The client will see that the server lacks
> files it holds locally. The naive reading — "missing on the server means deleted remotely" — would wipe
> fresh work **on every device at once**, precisely when the user is already recovering from a failure.
>
> The rule: after a `restore_epoch` change, local files absent from the server are treated as **new local
> files** and uploaded. Whatever really was deleted before the failure, the user deletes once more —
> cheaper than the alternative.
>
> The rule is about `restore_epoch` **only**. A `vaults.reset_epoch` change is the opposite instruction and
> the resync that follows it *does* apply deletions (D-79) — that is the entire reason there are two
> counters rather than one. Never state this as "after an epoch change": that phrasing is what merges the
> two back into one.

## Backup depth and the collector

Restoring a dump older than the GC quarantine yields references to blobs the collector has already removed.
Two ways out, and the choice is deliberate — read both as describing the quarantine once it exists; until
then the effective quarantine is zero and every restore should expect the report below:

- keep the quarantine longer than the backup retention — simple, but a quarantine measured in months means
  deleted space is not reclaimed for months;
- **keep the quarantine short and verify integrity during the restore**, producing a list of lost blobs.
  Chosen: an honest report of "13 files not restored" beats a store that never frees space. **Built**
  (#155): `restore-cli.js` ends by walking every address the restored database references and naming the
  ones the restored store does not have — the same walk `verifyBackup` runs over a copy, pointed at the
  live store, where it answers the other question.

## Removing a copy

**A copy somebody took by hand is removed by hand**: from the console, per row and behind a confirmation
naming it. Those copies pile up at the rate somebody asks for them — a rate a person can keep up with — and
a server that deleted them on a rule nobody re-reads would be a server that deletes backups.

**Scheduled copies have a number to keep** (D-141), because the schedule is a machine producing them. Once
there are more than that, the oldest scheduled copies are removed through the same removal the row's button
uses, with every refusal below. The number belongs to the schedule and reaches only what the schedule took;
a copy taken by hand is never swept.

**The run stays in the history and its `destination` becomes null.** Dropping the row would leave the files
behind with nothing referencing them, which is exactly the state an operator watching free space disappear
cannot investigate. A row with no destination says what happened: this backup ran, and its copy is gone.
It is also what makes the verification skip it, since that already asks for a destination.

**Four refusals, each a decision rather than a check.** A destination outside this deployment's backup
directory is refused, because `destination` is a text column and a value from a restored dump or another
host would otherwise become a recursive delete of whatever that path names *here*. The **newest good copy**
is refused, because it is what a restore would use and what the verification reads — a server that will not
leave itself without a backup is worth more than one that does exactly as it is told. A run still in
progress is refused, and a copy already gone is not an error.

## The history and the directory

`backup_runs` is inside the database a restore replaces, so a restore brings back the history as it stood
when the copy was taken. The copies taken since are still in the backup directory, and nothing in the
database names them. **Each copy therefore carries its own run, and the start after a restore makes the
history agree with the directory** (D-145).

**`run.json` in the run directory holds the run's row**: timings, who asked (`source`), sizes, outcome,
verification. It is written once the dump is done, again when the run settles or fails, and again when a
check says something new. A copy without it restores just as well, so failing to write it is a warning and
not a failed backup. Copies an older release took are given theirs on an ordinary start, while the database
still knows what they were.

**While a restore is unconfirmed, each start compares the two**, after the migrations, because a restored
database may carry an older schema. Rows and directories are matched by the directory's **name**: another
host, or another mount, wrote a different path, and the row takes the one this server sees.

- **A run directory no row names is given a row**, from its `run.json`. It is then a copy like any other: it
  can be restored or removed, and retention counts it if the schedule took it. One whose `run.json` still
  says `running` was interrupted among its blobs, and is listed as failed.
- **Without a usable `run.json` the row is read from disk**: the start from the directory's name, the rest
  from the files. Its `source` is `manual`, so **retention never removes it** — the server cannot tell that
  the schedule took it. It is not marked verified. Blobs the *restored* database references and the copy
  lacks are put on its row as an error; that database is older than the copy, so this finds a copy cut off
  early and cannot prove one whole. A directory missing either half is listed as failed, so that what it
  occupies can be seen and removed.
- **A row whose directory is not there loses its destination**: the copy was removed after the restored one
  was taken. Except when there is no run directory at all, which is what a volume that is not mounted looks
  like.

**The schedule waits for the confirmation, and then counts from it.** It came back with the database, number
to keep included, and a run ends by sweeping. A halted server takes no scheduled backup, and a moment that
passed before the confirmation is not owed, so whoever confirmed has until the next one to look at the number.

## What backups do not replace

- **Version history is not a backup.** It lives in the same database: corruption or a mistaken `DROP`
  takes the files and their history together. The presence of `versions` creates a false sense of safety,
  which is worth remembering separately.
- **A single user cannot be restored.** Blobs are shared, and `refcount` and `user_blobs` are computed
  across the whole database. The granularity is **the whole server**; a partial restore is a manual
  operation with reference reconciliation, not a supported scenario.
- **Clients need no backup.** The vault is ordinary files on disk; a lost local plugin state is rebuilt by
  a full rescan.

## Procedure

**Backup — when somebody presses the button, or when the schedule says so** (D-121, D-141):

1. open the window: new writes are refused, record `window_opened_at`;
2. `pg_dump`;
3. snapshot the blob store;
4. close the window — in a `finally`, or a failed run leaves the server refusing writes for ever;
5. settle the row — `window_closed_at`, status, size, and the blob count — and write it into the copy
   (D-145);
6. **then**, with the window shut, walk the copy and record what the walk found.

**On a schedule** (D-141) the steps are the same; what differs is who starts them, and what happens when
starting them would be wrong:

- **One row holds the schedule** — on or off, a time, the weekdays, an IANA zone, and how many scheduled
  copies to keep — edited from Console → Backups. It is off until an operator turns it on; nothing is
  configured at install time.
- **A tick every minute** asks whether a moment is due and claims it with a conditional `UPDATE` on that
  row, so two ticks, or two server instances, take one backup and not two.
- **It waits for a collector pass, and not for another backup.** A pass ends by itself, and meeting one is
  ordinary: both run off timers that start with the server, and a server makes its first pass as it starts,
  a minute before it catches up a moment it was off for. So the run waits up to ten minutes for the lock,
  while writes go on being accepted, because the window opens only once the lock is granted. It claims its
  moment after the wait, so a server stopped meanwhile still owes it. Another backup this server is taking,
  or begins to take during the wait, is a copy already being made, so the run does not wait for it. One
  taken by hand from psql holds the same lock and looks like a pass. A run that gives up is recorded as
  `skipped`, with what held the lock; the next moment is already on the schedule.
- **A late server does not catch up by day.** A moment missed by more than six hours — the server was not
  running — is recorded as missed rather than taken at a time nobody chose, because the window refuses
  every device's writes.
- **Retention is the schedule's.** After a scheduled run succeeds, scheduled copies beyond the number
  kept are removed, oldest first, through the same removal the console's button uses: the rows stay,
  without a destination. A copy somebody took by hand is never swept. The card shows what the copies
  cost on disk, and what a new number would remove, before it is saved.
- **Nothing fails silently.** Every skip and miss is a row and a server log line; the console raises a
  banner when the last scheduled run failed, or when a moment passed over an hour ago with nothing
  answering it.

Steps 2 and 3 are **not** interchangeable, for the reason above (D-114): a window that only refuses new
writes leaves the ones already running, and blobs-first is what turns one of those into a file that
restores and cannot be opened. Steps 1 and 4 are not optional, and a run that records neither is not a
usable copy no matter what its status column says.

**Step 5 is after step 4 on purpose** (issue #536): a row that says `ok` or `failed` means **the server
accepts writes again**, because that row is what anybody waiting for a backup reads. The collector's lock is
let go only after step 5, so neither a collector pass nor another backup starts before this run is written
down. What acts on copies waits for the same moment: asking for a restore, verifying a copy and removing one
are answered once step 5 is done. A restore stops the server, and one stopped in between would leave a good
copy whose `run.json` says it was interrupted.

**A run that cannot be recorded is not taken** (issue #543). If the row of step 1 cannot be written, the window
closes at once, the lock is let go, and whoever asked is told the backup failed and why: the console lists
and restores copies by their rows, so a copy without one would only take up disk. The failure itself is kept
in the server log, and a scheduled moment lost this way is one that nothing answered, which the banner
reports after its hour. A run whose row exists goes on even if whoever asked could not be told it started.

**Step 6 is after step 4 on purpose** (#225). It used to sit between 3 and 4, which put a walk over every
blob address in the copy inside the interval where the server turns writes away — and the window buys it
nothing. What the window is for is the two legs describing nearly the same instant in the one safe order;
by the time the copy is walked both legs are on disk and the copy cannot change, whether or not writes
are being accepted. The cost scaled with the store: seconds on an empty vault, a full walk added to an
outage on a real one. The row is therefore briefly `ok` with nothing said about its wholeness, which is
the state it is actually in.

**Restore:**

1. stop the service — never restore under load. **Asking from the console does this**: the button writes
   the request down and the server exits, so the restore runs on the way back up, before a connection is
   opened for serving (D-92). Typing the command with the server stopped is the same step by hand;
2. restore blobs, then the database. **Between the two the restore leaves the state file above the
   database** (D-96), so the next start finds the database behind it and halts. A copy taken since
   the last confirmed restore carries the same epoch the file holds, so without this the two would agree and
   nothing would halt. A `pg_restore` that fails halts the next start as well: whether it had already changed
   something is not knowable, and a halt nobody needed costs one confirmation. A database replaced **without**
   this procedure raises nothing — see [15](15-operator-manual.md).
   The dump was taken while its own run was still in progress, so the restored database holds that run as
   `running`. The restore settles it: the copy just restored from is `ok`, with its figures read from disk
   and checked like a new one, and can be restored again. Copies taken after it are put back into the history
   at the next start ([above](#the-history-and-the-directory));
3. **raise `restore_epoch` above every epoch that has ever been handed out.** Not `+ 1`: the restored
   database brings back an *old* epoch with it, and a blind increment can land on a value clients have
   already seen — cursors from that generation would pass validation and the protection would be off
   precisely when it is needed. The new value is
   `max(state file, restored database) + 1`, where the state file is the copy the server keeps outside
   every dump (D-92) and which therefore is never below the newest epoch the server ever ran with;
4. run the integrity check and collect the list of lost blobs;
5. start the service; clients will resync on their own;
6. tell the users — not because it is required, but because they will see a long synchronisation and should
   know why.

## Verification

> **A backup that has never been restored is not a backup.**

**The server checks one thing, and nothing runs it unasked.** Every backup applies the check to the
copy it just wrote, once its row is settled and the window is shut (step 6 above), and the console's
Verify button reopens any copy on demand. Both say the copy **arrived**.

It does **not** say the archive can be read. A `pg_dump` that fails to restore — a version mismatch, a
truncated file, a corrupt archive — passes this check and fails at the moment it is needed. **The server
does not test that for you**, and the sentence at the top of this section is therefore addressed to a
person: restore a copy somewhere safe, on whatever rhythm the data deserves, and find out while it still
costs nothing.

Nor can either say the data is **correct** — nothing outside the vaults' own keys could tell. That is
what the quarterly check below is for.

Quarterly, by hand: restore into a separate instance and run the check —

- every `nodes.sha256` is present in the blob store;
- **every `versions.sha256` as well**;
- every blob either has a reference or is marked for collection;
- `head_rev` is not lower than the maximum journal revision, for every vault;
- every node carrying a share mark belongs to a live participant of that share, and the folder each share
  names carries that share's root item — the replication invariants, which a restore can break silently;
- `user_blobs` counters match a recount.

> **A check that skips `versions` misses exactly the loss a backup is for.** History is a separate,
> long-lived log with its own retention ([03](03-data-model.md)): a blob can be present for a node's
> current version and gone for an older one. A restore then passes verification with a damaged history, and
> it surfaces at the worst possible moment — when someone opens the version list precisely because they
> lost the current file.

The same check serves post-incident diagnosis. Write it once.
