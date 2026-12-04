/**
 * The bad day: a backup is put back.
 *
 * Named for what happens rather than for the module it reaches (AGENTS.md), and the name is the point.
 * `restore-run.test.ts` asked "does this file work"; every unit did, while the argv contract lived
 * *between* two files and no unit test was looking — which is how issue #171 shipped a restore that
 * could not restore. A suite named for the day has to name the real command, and one of these does.
 *
 * The interesting parts are the two refusals and the report, not the copying: a restore under a live
 * server, or against a directory that is not a backup, is how an installation loses both the old data
 * and the new; and one that cannot bring everything back has to **say so**.
 *
 * **Its own process.** It counts connections to the database, so anything else in the same process that
 * opens one makes its answer wrong. `tsx --test test/*.test.ts` gives a file a process.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, writeFile, rename, rm, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { connect, type Db } from '../src/db.js';
import { restoreArgv, runCommand } from '../src/restore-argv.js';
import { listBackups, runBackup, settleInterruptedRuns } from '../src/backup.js';
import { copyAt, whatIsMissing } from '../src/backup-copy.js';
import { backupLegs, backupRunDir, runDirOf, serverVersionLine } from '../src/backup-legs.js';
import { reconcileRuns, recordOlderRuns } from '../src/backup-reconcile.js';
import { removeBackupCopy } from '../src/backup-remove.js';
import { saveSchedule } from '../src/backup-schedule.js';
import { sweepScheduledCopies, takeScheduledBackup } from '../src/backup-scheduler.js';
import { openStore } from '../src/blobs/store.js';
import { claimInstance } from '../src/instance.js';
import { currentDatabase, otherConnections, restoreFrom } from '../src/restore-run.js';
import { checkRestoreState, confirmRestore, readFileEpoch, restoreStatus, writeEpochFile } from '../src/restore.js';
import { ensureSchema } from '../src/schema.js';
import { claimSeededAdmin, SEEDED_ADMIN_ID } from './support/accounts.js';
import { scratchDatabases, scratchUrl } from './support/scratch.js';

let db: Db;
let root: string;

before(async () => {
  db = connect(loadConfig().databaseUrl);
  root = await mkdtemp(join(tmpdir(), 'syncserver-restore-'));
});

after(async () => {
  await rm(root, { recursive: true, force: true });
  await db.close();
});

/** Where a restore leaves its mark and looks for this server's own copies, for a test about neither. */
const places = () => ({ stateFile: join(root, 'restore.epoch'), backupRoot: root });

/** A directory shaped like a backup run: the dump beside the blob copy. */
const aBackup = async (name: string, blobs: Record<string, string> = {}): Promise<string> => {
  const dir = join(root, name);
  await mkdir(join(dir, 'blobs'), { recursive: true });
  await writeFile(join(dir, 'database.dump'), 'not a real dump');
  for (const [key, body] of Object.entries(blobs)) {
    await mkdir(join(dir, 'blobs', key.slice(0, 2)), { recursive: true });
    await writeFile(join(dir, 'blobs', key.slice(0, 2), key), body);
  }
  return dir;
};

describe('what is not a backup', () => {
  it('refuses a directory with no dump, naming the file', async () => {
    const dir = join(root, 'empty');
    await mkdir(join(dir, 'blobs'), { recursive: true });
    const wrong = await whatIsMissing(copyAt(dir));
    assert.match(wrong!, /database\.dump is missing/);
  });

  it('refuses a dump with no blob copy', async () => {
    const dir = join(root, 'dump-only');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'database.dump'), 'x');
    assert.match((await whatIsMissing(copyAt(dir)))!, /blobs is missing/);
  });

  it('accepts one that has both', async () => {
    assert.equal(await whatIsMissing(copyAt(await aBackup('whole'))), undefined);
  });

  it('checks before it touches anything', async () => {
    // The order matters more than the message: a restore that copied blobs and THEN discovered the dump
    // was missing would have changed the store for a restore that cannot happen. So the assertion is
    // about the store, not about the answer — the answer was the same when the check ran last.
    const dir = join(root, 'no-dump');
    await mkdir(join(dir, 'blobs'), { recursive: true });
    await writeFile(join(dir, 'blobs', 'something'), 'would have been copied');
    const live = join(root, 'live-untouched');

    const out = await restoreFrom(db, dir, {
      ...places(),
      blobStorePath: live,
      restoreCommand: ['false'],
      store: { size: async () => undefined },
      log: () => undefined,
    });

    assert.deepEqual('kind' in out ? out.kind : out, 'not_a_backup');
    await assert.rejects(readFile(join(live, 'something')), 'the store was never written');
  });
});

describe('refusing to run under a live server', () => {
  it('counts the other connections to this database', async () => {
    // "Am I alone" has an exact answer; "is the server stopped" is a guess about another process.
    const before = await otherConnections(db);
    const second = connect(loadConfig().databaseUrl);
    await second.query('SELECT 1');
    assert.equal(await otherConnections(db), before + 1);
    await second.close();
  });

  it('stops before copying anything when somebody else is connected', async () => {
    // `pg_restore --clean` drops and recreates what it restores. Under a running server that is not a
    // race to be careful about — it is open transactions against tables being dropped.
    const second = connect(loadConfig().databaseUrl);
    await second.query('SELECT 1');

    const live = join(root, 'live-refused');
    const out = await restoreFrom(db, await aBackup('under-a-server'), {
      ...places(),
      blobStorePath: live,
      // A command that would fail loudly if it were ever reached.
      restoreCommand: ['false'],
      store: { size: async () => undefined },
      log: () => undefined,
    });

    assert.equal('kind' in out ? out.kind : undefined, 'server_running');
    await assert.rejects(readFile(join(live, 'aa', 'aa')), 'nothing was copied');
    await second.close();
  });

  it("does not take the booting server's own instance claim for a server running under it", async () => {
    // The boot claims the database (D-144) before it carries out a restore the console asked for, and
    // keeps the claim across it. Counted as somebody else, that claim refused every such restore as one
    // "under a live server" — and the request was already cleared, so the restore was simply lost.
    // A pool of its own, closed at the end: left idle in `db`'s pool, the claim's connection would be
    // "somebody else" to every restore after this one.
    const claimant = connect(loadConfig().databaseUrl);
    await claimant.session(async (claim) => {
      assert.deepEqual(await claimInstance(claim), { ok: true });
      const { rows } = await claim.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      const out = await restoreFrom(db, await aBackup('under-its-own-claim'), {
        ...places(),
        blobStorePath: join(root, 'live-under-its-own-claim'),
        restoreCommand: ['true'],
        store: { size: async () => 1 },
        log: () => undefined,
        ours: [rows[0]!.pid],
      });
      assert.ok(!('kind' in out), `it ran: ${JSON.stringify(out)}`);
    }).finally(() => claimant.close());
  });
});

describe('the report a restore leaves behind', () => {
  it('names every address the database references and the store does not have', async () => {
    // The decision docs/08 recorded — "an honest report of '13 files not restored' beats a store that
    // never frees space" — and the only moment the question means anything is after both halves are
    // back. Asked of the LIVE store, not of the copy.
    const dir = await aBackup('with-a-report');
    const held = new Set(['aa'.repeat(32)]);
    const out = await restoreFrom(db, dir, {
      ...places(),
      blobStorePath: join(root, 'live-report'),
      // `true` exits zero and does nothing: this test is about the walk, not about pg_restore.
      restoreCommand: ['true'],
      store: { size: async (key) => (held.has(key.split('/').pop() ?? '') ? 1 : undefined) },
      log: () => undefined,
    });

    assert.ok(!('kind' in out), 'it ran');
    if ('kind' in out) return;
    // Whatever this development database holds, the answer has the shape of an answer: every address
    // it walked, and the ones that are absent are a subset of them.
    assert.equal(typeof out.checked, 'number');
    assert.ok(out.missing.length <= out.checked);
  });

  it('copies the blobs into the live store rather than over it', async () => {
    // A blob the store has and the copy does not is unreferenced content, which the collector already
    // knows how to remove. Deleting it here would be a restore taking away what it was not asked about.
    const dir = await aBackup('additive', { ['bb'.repeat(32)]: 'restored bytes' });
    const live = join(root, 'live-additive');
    await mkdir(join(live, 'cc'), { recursive: true });
    await writeFile(join(live, 'cc', 'cc'.repeat(32)), 'was already here');

    await restoreFrom(db, dir, {
      ...places(),
      blobStorePath: live,
      restoreCommand: ['true'],
      store: { size: async () => 1 },
      log: () => undefined,
    });

    assert.equal(await readFile(join(live, 'bb', 'bb'.repeat(32)), 'utf8'), 'restored bytes');
    assert.equal(await readFile(join(live, 'cc', 'cc'.repeat(32)), 'utf8'), 'was already here');
  });
});

describe('the arguments pg_restore actually sees', () => {
  // The defect this suite could not see: every test above injects `true` in place of the binary, so the
  // argv went unread for as long as it was wrong. `RESTORE_DB_COMMAND` ends at `-d`, and the restore
  // appended the dump straight after it — handing pg_restore the archive path where it expected a
  // database name (#171).
  it('puts the database before the archive', () => {
    const { cmd, args } = restoreArgv(
      ['pg_restore', '--clean', '--if-exists', '--no-owner', '-d'],
      'syncserver',
      '/backups/run/database.dump',
    );
    assert.equal(cmd, 'pg_restore');
    assert.deepEqual(args, [
      '--clean', '--if-exists', '--no-owner', '-d', 'syncserver', '/backups/run/database.dump',
    ]);
  });

  it('treats an override that forgot `-d` the same as one that carries it', () => {
    // The setting is an operator's to change, and the shape it has to end in is not something they
    // should have to know. Both spellings, and `--dbname`, arrive at the same argv.
    const expected = ['--no-owner', '-d', 'syncserver', '/dump'];
    for (const command of [
      ['pg_restore', '--no-owner'],
      ['pg_restore', '--no-owner', '-d'],
      ['pg_restore', '--no-owner', '--dbname'],
    ]) {
      assert.deepEqual(restoreArgv(command, 'syncserver', '/dump').args, expected);
    }
  });

  it('refuses to run a command that names no binary', () => {
    assert.throws(() => restoreArgv([], 'syncserver', '/dump'), /no restore binary/);
  });

  it('takes the database from the connection, so it cannot name a different one', async () => {
    // Not from DATABASE_URL: that variable may be unset, leaving the name to libpq, and a second place
    // to say which database this is would be a way to restore into the wrong one and be told it worked.
    const [onDb] = await db.query<{ name: string }>('SELECT current_database() AS name');
    assert.equal(await currentDatabase(db), onDb?.name);
  });

  it('hands those arguments to the binary it runs', async () => {
    // Not a unit test of the helper twice over: this one goes through `restoreFrom` and execFile, so it
    // fails if the restore ever stops asking. `sh -c` writes what it was given and exits zero.
    const dir = await aBackup('argv');
    const seen = join(root, 'argv-seen');
    const out = await restoreFrom(db, dir, {
      ...places(),
      blobStorePath: join(root, 'live-argv'),
      restoreCommand: ['sh', '-c', `printf '%s\n' "$@" > ${seen}`, 'sh', '-d'],
      store: { size: async () => 1 },
      log: () => undefined,
    });

    assert.ok(!('kind' in out), 'it ran');
    assert.deepEqual((await readFile(seen, 'utf8')).trim().split('\n'), [
      '-d', await currentDatabase(db), join(dir, 'database.dump'),
    ]);
  });

  it('does not touch the blob store when the configuration cannot make a command', async () => {
    // A misconfiguration found after the blob copy would leave the store written to by a restore that
    // never ran — the half-applied state this file exists to keep harmless.
    const dir = await aBackup('unconfigured', { ['dd'.repeat(32)]: 'should not arrive' });
    const live = join(root, 'live-unconfigured');
    await assert.rejects(
      restoreFrom(db, dir, {
        ...places(),
        blobStorePath: live,
        restoreCommand: [],
          store: { size: async () => 1 },
        log: () => undefined,
      }),
    );
    assert.equal(existsSync(live), false, 'nothing was copied');
  });
});

/**
 * From a copy, through a restore, to a start — the sequence no test walked (#517).
 *
 * The halt's own suite writes a higher number into the state file and checks what follows, which is
 * the half that always worked. What was broken is that nothing in a restore ever wrote it. So these
 * go through a real `pg_dump` and a real `pg_restore`, into a database of their own.
 */
describe('the start after a restore', () => {
  let scratch: ReturnType<typeof scratchDatabases>;
  before(() => {
    scratch = scratchDatabases();
  });
  after(() => scratch.drop());

  const quiet = { log: () => undefined };

  /** A server's database and state file, as they stand after its first start. */
  const aServer = async (name: string): Promise<{ own: Db; stateFile: string }> => {
    const own = await scratch.empty(name);
    await ensureSchema(own, quiet);
    // Claimed, or every answer is `bootstrap_pending` and says nothing about a restore.
    await claimSeededAdmin(own);
    const stateFile = join(root, name, 'restore.epoch');
    await writeEpochFile(stateFile, (await restoreStatus(own, stateFile)).dbEpoch);
    return { own, stateFile };
  };

  const copyOf = async (name: string, blobs: Record<string, string> = {}): Promise<string> => {
    const dir = await aBackup(`copy-of-${name}`, blobs);
    await runCommand('pg_dump', ['--format=custom', '-d', scratchUrl(name), '-f', copyAt(dir).dump]);
    return dir;
  };

  /**
   * A closed pool and a finished `pg_dump` leave a backend PostgreSQL has not reaped yet, and the restore
   * counts it as a server still running. Bounded, so one that really is still there reaches the refusal.
   */
  const alone = async (own: Db): Promise<void> => {
    for (let i = 0; i < 100 && (await otherConnections(own)) > 0; i++) await setTimeout(50);
  };

  const putBack = async (own: Db, dir: string, stateFile: string, restoreCommand = loadConfig().restoreCommand) => {
    await alone(own);
    return restoreFrom(own, dir, {
      stateFile,
      backupRoot: root,
      blobStorePath: join(root, 'live-scratch'),
      restoreCommand,
      store: { size: async () => 1 },
      ...quiet,
    });
  };

  it('halts on a copy from the current epoch, and works again once it is confirmed', async () => {
    const { own, stateFile } = await aServer('syncserver_restore_current');
    const out = await putBack(own, await copyOf('syncserver_restore_current'), stateFile);
    assert.ok(!('kind' in out), `it ran: ${JSON.stringify(out)}`);

    const app = await buildApp(own, { ...loadConfig(), restoreStateFile: stateFile });
    const halted = await app.inject({ method: 'GET', url: '/vaults' });
    assert.equal(halted.statusCode, 503, 'the server starts halted');
    assert.equal(halted.json().error, 'restore_pending');

    const { epoch } = await confirmRestore(own, { id: SEEDED_ADMIN_ID, login: 'admin' }, stateFile);
    assert.ok(epoch > 1, 'above the epoch every cursor issued so far carries');
    assert.notEqual((await app.inject({ method: 'GET', url: '/vaults' })).json().error, 'restore_pending');
    await app.close();
    await own.close();

    // And the next one is noticed as well: a confirmation puts the two numbers level again, which is
    // the state every restore starts from. A pool of its own, as the next process would have: the
    // restore counts what the served one left open as a server still running.
    const next = connect(scratchUrl('syncserver_restore_current'));
    const again = await putBack(next, await copyOf('syncserver_restore_current'), stateFile);
    assert.ok(!('kind' in again), `it ran: ${JSON.stringify(again)}`);
    assert.equal((await restoreStatus(next, stateFile)).pending, true);
    await next.close();
  });

  it('lists the copy it was restored from as a good one, though its dump calls the run unfinished', async () => {
    const name = 'syncserver_restore_row';
    const { own, stateFile } = await aServer(name);
    // The path another host wrote: what is matched is the directory's name.
    await own.query(
      `INSERT INTO backup_runs (window_opened_at, destination) VALUES (now(), $1), (now(), '/elsewhere/another-run')`,
      [`/elsewhere/copy-of-${name}`],
    );
    const dir = await copyOf(name, { ['ee'.repeat(32)]: 'twelve bytes' });
    const out = await putBack(own, dir, stateFile);
    assert.ok(!('kind' in out), `it ran: ${JSON.stringify(out)}`);
    assert.equal(await settleInterruptedRuns(own), 1, 'a run that really was interrupted still is');

    const runs = await listBackups(own);
    const restored = runs.find((r) => r.destination === dir);
    assert.equal(restored?.status, 'ok', 'so the console offers it again');
    assert.equal(restored?.error, null);
    assert.equal(restored?.blobCount, '1');
    assert.equal(Number(restored?.bytes), (await stat(copyAt(dir).dump)).size + 12);
    assert.ok(restored?.verifiedAt, 'and it was checked as a new copy is');
    assert.equal(runs.find((r) => r.destination !== dir)?.status, 'failed');
    await own.close();
  });

  it('does not claim to hold a copy that was brought from somewhere else', async () => {
    const name = 'syncserver_restore_usb';
    const { own, stateFile } = await aServer(name);
    await own.query(`INSERT INTO backup_runs (window_opened_at, destination) VALUES (now(), $1)`, [
      `/elsewhere/copy-of-${name}`,
    ]);
    const dir = await copyOf(name);
    const usb = join(root, 'usb', `copy-of-${name}`);
    await mkdir(join(root, 'usb'));
    await rename(dir, usb);
    await putBack(own, usb, stateFile);

    assert.equal(await settleInterruptedRuns(own), 0, 'the run is not a failure');
    assert.deepEqual(await listBackups(own), [], 'and not a copy this server could restore from');
    await own.close();
  });

  describe('the copies taken after the one restored from', () => {
    /** A server with a backup root of its own, and a way to take a real copy into it. */
    const aServerWithCopies = async (name: string) => {
      const { own: first, stateFile } = await aServer(name);
      // Replaced at each restore, as the process is: the restore counts what the last one left open
      // as a server still running.
      let own = first;
      const home = join(root, `home-of-${name}`);
      const backups = join(home, 'backups');
      const live = join(home, 'blobs');
      await mkdir(join(live, 'aa'), { recursive: true });
      await mkdir(backups);
      await writeFile(join(live, 'aa', 'aa'.repeat(32)), 'twelve bytes');
      const version = await serverVersionLine(own);
      const take = async (at: string, source: 'manual' | 'schedule' = 'manual', broken = false): Promise<string> => {
        const runDir = backupRunDir(new Date(at));
        const dir = runDirOf(backups, runDir);
        const legs = backupLegs(backups, ['pg_dump', '--format=custom', '-d', scratchUrl(name)], live, runDir, version);
        const out = await runBackup(
          own,
          broken ? { ...legs, copyBlobs: async () => { await legs.copyBlobs(); throw new Error('the disk filled up'); } } : legs,
          dir,
          { source, log: () => undefined, warn: () => undefined, openCopy: (d) => openStore(copyAt(d).blobs) },
        );
        assert.equal(out.status, broken ? 'failed' : 'ok', String(out.error));
        return dir;
      };
      /** The restore, and what the start after it does to the history. */
      const restoreAndStart = async (dir: string): Promise<void> => {
        await own.close();
        own = connect(scratchUrl(name));
        await alone(own);
        const out = await restoreFrom(own, dir, {
          stateFile, backupRoot: backups, blobStorePath: live, store: openStore(live),
          restoreCommand: loadConfig().restoreCommand, ...quiet,
        });
        assert.ok(!('kind' in out), `it ran: ${JSON.stringify(out)}`);
        await settleInterruptedRuns(own);
        assert.equal((await checkRestoreState(own, stateFile)).pending, true);
        await reconcileRuns(own, backups, () => undefined);
      };
      const row = async (dir: string) => (await listBackups(own)).find((r) => r.destination === dir);
      return { current: () => own, stateFile, backups, take, restoreAndStart, row };
    };

    it('are listed again as they were, and count for the schedule that took them', async () => {
      const { current, backups, take, restoreAndStart, row } = await aServerWithCopies('syncserver_restore_newer');
      const first = await take('2026-08-01T02:00:00Z', 'schedule');
      const second = await take('2026-08-02T02:00:00Z', 'schedule');
      const byHand = await take('2026-08-02T09:00:00Z');
      const broken = await take('2026-08-02T10:00:00Z', 'manual', true);
      const last = await take('2026-08-03T02:00:00Z', 'schedule');
      const before = new Map(await Promise.all([second, byHand, broken, last].map(async (d) => [d, await row(d)] as const)));

      await restoreAndStart(first);

      for (const [dir, was] of before) {
        const { id: _, ...now } = (await row(dir)) ?? assert.fail(`${dir} is not in the list`);
        const { id: __, ...then } = was!;
        assert.deepEqual(now, then);
      }
      assert.equal((await row(byHand))!.source, 'manual');
      assert.match((await row(broken))!.error!, /the disk filled up/, 'a failed run is not promoted to a copy');
      assert.ok((await row(last))!.verifiedAt);

      // A second start finds nothing left to do.
      const listed = (await listBackups(current())).length;
      await reconcileRuns(current(), backups, () => undefined);
      assert.equal((await listBackups(current())).length, listed);

      assert.equal(await sweepScheduledCopies(current(), backups, 2, () => undefined), 1);
      assert.ok(!existsSync(first), 'the oldest scheduled copy is the one past the number kept');
      assert.ok(existsSync(byHand));
      assert.equal(await removeBackupCopy(current(), backups, (await row(byHand))!.id), undefined);
      assert.ok(!existsSync(byHand));
      await current().close();
    });

    it('can be restored from in their turn', async () => {
      const { current, take, restoreAndStart, row } = await aServerWithCopies('syncserver_restore_forward');
      const older = await take('2026-08-01T02:00:00Z');
      const newer = await take('2026-08-02T02:00:00Z', 'schedule');
      await restoreAndStart(older);
      assert.equal((await row(newer))?.status, 'ok');
      await restoreAndStart(newer);
      assert.equal((await row(newer))?.status, 'ok');
      assert.equal((await row(newer))?.source, 'schedule');
      assert.equal((await row(older))?.status, 'ok');
      await current().close();
    });

    it('are not called good when the process went while copying them', async () => {
      const { current, take, restoreAndStart, row } = await aServerWithCopies('syncserver_restore_killed');
      const first = await take('2026-08-01T02:00:00Z');
      const killed = await take('2026-08-02T02:00:00Z', 'schedule');
      // What the run writes after its dump, and what a kill among the blobs leaves in place.
      const { finished_at: _, window_closed_at: __, blobs_done_at: ___, ...after } = JSON.parse(await readFile(copyAt(killed).record, 'utf8'));
      await writeFile(copyAt(killed).record, JSON.stringify({ ...after, status: 'running' }));
      await restoreAndStart(first);
      assert.equal((await row(killed))?.status, 'failed');
      assert.equal((await row(killed))?.source, 'schedule');
      assert.match((await row(killed))!.error!, /interrupted/);
      await current().close();
    });

    it('are safe from the restored schedule until somebody has seen it', async () => {
      const { current, stateFile, backups, take, restoreAndStart } = await aServerWithCopies('syncserver_restore_schedule');
      // The number the restored copy remembers, and the moments passed since it was taken.
      await saveSchedule(current(), { enabled: true, time: '02:00', days: [0, 1, 2, 3, 4, 5, 6], zone: 'UTC', keep: 1 }, new Date('2026-08-01T00:00:00Z'));
      const copies = [];
      for (const day of ['01', '02', '03']) copies.push(await take(`2026-08-${day}T02:00:00Z`, 'schedule'));
      await restoreAndStart(copies[0]!);

      const deps = { destination: backups, makeLegs: () => assert.fail('a backup was started') };
      const tick = () => takeScheduledBackup(current(), deps, new Date(), () => undefined);
      assert.equal(await tick(), 'none', 'not while the server is halted');
      await confirmRestore(current(), { id: SEEDED_ADMIN_ID, login: 'admin' }, stateFile);
      assert.equal(await tick(), 'none', 'and not for a moment that passed before the confirmation');
      for (const dir of copies) assert.ok(existsSync(dir));
      await current().close();
    });

    it('keep who took them when an older release took them and this one has started since', async () => {
      const { current, backups, take, restoreAndStart, row } = await aServerWithCopies('syncserver_restore_upgraded');
      const first = await take('2026-08-01T02:00:00Z');
      const older = await take('2026-08-02T02:00:00Z', 'schedule');
      await rm(copyAt(older).record);
      await recordOlderRuns(current(), backups);
      await restoreAndStart(first);
      assert.equal((await row(older))?.source, 'schedule');
      assert.ok((await row(older))?.verifiedAt);
      await current().close();
    });

    it('that carry no record of their own are read from disk, and belong to nobody’s schedule', async () => {
      const { current, backups, take, restoreAndStart, row } = await aServerWithCopies('syncserver_restore_unrecorded');
      const first = await take('2026-08-01T02:00:00Z');
      const whole = await take('2026-08-02T02:00:00Z', 'schedule');
      const torn = await take('2026-08-03T02:00:00Z', 'schedule');
      const half = await take('2026-08-04T02:00:00Z', 'schedule');
      await rm(copyAt(whole).record);
      await writeFile(copyAt(torn).record, '{"status":"ok"');
      await rm(copyAt(half).record);
      await rm(copyAt(half).blobs, { recursive: true });
      await mkdir(join(backups, 'not-a-run'));

      await restoreAndStart(first);

      for (const dir of [whole, torn]) {
        const found = await row(dir);
        assert.equal(found?.status, 'ok');
        assert.equal(found?.source, 'manual', 'retention may not remove what it cannot tell the schedule took');
        assert.equal(found?.blobCount, '1');
        assert.equal(Number(found?.bytes), (await stat(copyAt(dir).dump)).size + 12);
        assert.equal(found?.verifiedAt, null, 'nothing says it was ever checked');
      }
      assert.equal(new Date((await row(whole))!.startedAt).toISOString(), '2026-08-02T02:00:00.000Z');
      assert.equal((await row(half))?.status, 'failed', 'half a copy is listed so it can be removed');
      assert.match((await row(half))!.error!, /blobs is missing/);
      assert.equal((await listBackups(current())).length, 4, 'and nothing else in the directory is a run');
      await current().close();
    });

    it('leave the list when the restored history names copies that have since gone, or moved', async () => {
      const { current, backups, take, restoreAndStart, row } = await aServerWithCopies('syncserver_restore_gone');
      const gone = await take('2026-08-01T02:00:00Z', 'schedule');
      const moved = await take('2026-08-02T02:00:00Z', 'schedule');
      // As another host, or a container with another mount, recorded it.
      await current().query(`UPDATE backup_runs SET destination = '/elsewhere/backup-2026-08-02T02-00-00-000Z' WHERE destination = $1`, [moved]);
      const from = await take('2026-08-03T02:00:00Z');
      await rm(gone, { recursive: true });

      await restoreAndStart(from);

      assert.equal(await row(gone), undefined);
      assert.equal((await row(moved))?.source, 'schedule', 'matched by name, so it is one row and not two');
      assert.equal((await listBackups(current())).length, 2);
      // A root with nothing in it may be a volume that is not mounted, so it writes nothing off.
      await rm(backups, { recursive: true });
      await mkdir(backups);
      await reconcileRuns(current(), backups, () => undefined);
      assert.ok(await row(moved));
      await current().close();
    });
  });

  it('lets a server with no administrator be claimed while it is halted', async () => {
    // Its first restore failed, so there is nobody who could confirm it yet.
    const own = await scratch.empty('syncserver_restore_unclaimed');
    await ensureSchema(own, quiet);
    const stateFile = join(root, 'unclaimed', 'restore.epoch');
    await assert.rejects(putBack(own, await aBackup('fails-first'), stateFile, ['false']));

    const app = await buildApp(own, { ...loadConfig(), restoreStateFile: stateFile });
    const claimed = await app.inject({ method: 'POST', url: '/auth/bootstrap', payload: { password: 'a first password, long enough' } });
    assert.equal(claimed.statusCode, 201, claimed.body);
    assert.equal((await app.inject({ method: 'GET', url: '/vaults' })).json().error, 'restore_pending', 'still halted');
    await app.close();
    await own.close();
  });

  it('halts on a copy whose epoch is higher than any this server has seen', async () => {
    // A copy moved here from another installation, onto a server that has only just started.
    const elsewhere = await aServer('syncserver_restore_elsewhere');
    await elsewhere.own.query('UPDATE server_meta SET restore_epoch = 7');
    const dir = await copyOf('syncserver_restore_elsewhere');
    await elsewhere.own.close();

    const { own, stateFile } = await aServer('syncserver_restore_here');
    await putBack(own, dir, stateFile);
    assert.deepEqual(await restoreStatus(own, stateFile), { dbEpoch: 7, fileEpoch: 8, pending: true });
    await own.close();
  });

  it('halts on a restore into a database that holds nothing yet', async () => {
    await (await aServer('syncserver_restore_source')).own.close();
    const dir = await copyOf('syncserver_restore_source');
    const own = await scratch.empty('syncserver_restore_empty');
    const stateFile = join(root, 'empty', 'restore.epoch');
    await putBack(own, dir, stateFile);
    assert.equal((await restoreStatus(own, stateFile)).pending, true);
    await own.close();
  });

  it('halts on a restore that failed, because it may have stopped halfway', async () => {
    const { own, stateFile } = await aServer('syncserver_restore_failed');
    // The command loses what the epoch is read from, so the mark made before it is all there is, and
    // the reason reported has to be the command's own.
    const breaks = ['sh', '-c', `psql -q -d '${scratchUrl('syncserver_restore_failed')}' -c 'ALTER TABLE server_meta RENAME COLUMN restore_epoch TO lost'; echo 'out of space' >&2; exit 1`];
    await assert.rejects(putBack(own, await aBackup('fails'), stateFile, breaks), /out of space/);
    assert.equal(await readFileEpoch(stateFile), 2, 'above the 1 the database held');
    await own.close();
  });

  it('leaves a server alone when the restore was refused', async () => {
    const { own, stateFile } = await aServer('syncserver_restore_refused');
    const out = await putBack(own, join(root, 'no-such-copy'), stateFile);
    assert.equal('kind' in out && out.kind, 'not_a_backup');
    assert.equal(await readFileEpoch(stateFile), 1, 'nothing was touched, so there is nothing to confirm');
    await own.close();
  });
});
