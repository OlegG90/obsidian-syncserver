/**
 * The sync coordinator, driven with scripted deps.
 *
 * This is the layer that used to live untested inside main.ts, and the hazard was re-entry:
 * a manual "Sync now" and a push notification could both start an engine over the same
 * data.state, because the session's `use()` serves concurrent callers. The coordinator
 * owns the guard now, and the tests pin it down: only one pass at a time, a push hint
 * never prompts for the passphrase, and unlock → one pass → render runs in that order.
 */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { ApiError } from '../src/api/client.js';
import { openSyncCoordinator, RETRIES, RETRY_MS, type SyncCoordinatorDeps } from '../src/sync.js';
import { openGate } from '../src/gate.js';
import { openShareFlow } from '../src/share-flow.js';
import type { SyncReport } from '../src/engine/engine.js';

const emptyReport = (over: Partial<SyncReport> = {}): SyncReport => ({
  scanned: 1,
  pushed: [],
  pulled: [],
  matched: [],
  conflicts: [],
  renamed: [],
  deleted: [],
  removed: [],
  quarantined: [],
  vanished: [],
  unreadable: [],
  errors: [],
  events: [],
  ...over,
});

const flush = () => new Promise<void>((r) => setTimeout(r, 0));

const rig = (over: Partial<SyncCoordinatorDeps> = {}) => {
  const phases: unknown[] = [];
  const notices: string[] = [];
  let state: 'none' | 'locked' | 'open' = 'open';
  const calls = { unlock: 0, pass: 0 };
  const deps: SyncCoordinatorDeps = {
    gate: openGate(),
    sessionState: () => state,
    unlock: async () => {
      calls.unlock++;
      return true;
    },
    runPass: async () => {
      calls.pass++;
      return emptyReport();
    },
    setPhase: (p) => phases.push(p),
    notify: (m, d) => notices.push(d === undefined ? m : `${m} (${d}ms)`),
    ...over,
  };
  return {
    deps,
    phases,
    notices,
    calls,
    setState: (s: 'none' | 'locked' | 'open') => {
      state = s;
    },
  };
};

describe('a pass asked for by somebody who has to say so (#405)', () => {
  it('starts one when the session is open and nothing holds the gate', async () => {
    const r = rig();
    const sync = openSyncCoordinator(r.deps);
    assert.equal(sync.soon(), true);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(r.calls.pass, 1);
  });

  it('counts a pass already under way, which started after whatever asked', () => {
    const r = rig();
    const sync = openSyncCoordinator(r.deps);
    assert.ok(r.deps.gate.tryBegin('a sync'));
    assert.equal(sync.soon(), true);
    r.deps.gate.end();
  });

  it('says no when the session is locked, and asks for no passphrase', () => {
    const r = rig();
    r.setState('locked');
    assert.equal(openSyncCoordinator(r.deps).soon(), false);
    assert.equal(r.calls.unlock, 0);
  });

  it('says no when another operation holds the gate', () => {
    const r = rig();
    assert.ok(r.deps.gate.tryBegin('sharing the folder'));
    assert.equal(openSyncCoordinator(r.deps).soon(), false);
    assert.equal(r.calls.pass, 0);
    r.deps.gate.end();
  });
});

describe('the sync coordinator', () => {
  it('runs unlock → one pass → render in order', async () => {
    const r = rig();
    const sync = openSyncCoordinator(r.deps);
    await sync.run();
    assert.deepEqual(
      r.phases.map((p) => (p as { kind: string }).kind),
      ['syncing', 'idle'],
    );
    assert.equal(r.calls.pass, 1);
    assert.ok(r.notices.some((m) => m.includes('1 local files seen')));
  });

  it('renders a failed pass as failed, not as silence', async () => {
    const r = rig({ runPass: async () => { throw new Error('over_quota'); } });
    const sync = openSyncCoordinator(r.deps);
    await sync.run();
    const failed = r.phases.at(-1) as { kind: string; message: string };
    assert.equal(failed.kind, 'failed');
    assert.equal(failed.message, 'over_quota');
    assert.ok(r.notices.some((m) => m.includes('over_quota')));
  });

  it('refuses to start a second pass while one is running', async () => {
    let release!: (report: SyncReport) => void;
    const r = rig();
    r.deps.runPass = () => {
      r.calls.pass++;
      return new Promise<SyncReport>((resolve) => {
        release = resolve;
      });
    };
    const sync = openSyncCoordinator(r.deps);

    const first = sync.run();
    assert.equal(r.calls.pass, 1, 'the first pass started');

    await sync.run(); // manual, during the pass
    assert.equal(r.calls.pass, 1, 'the manual second run was refused');
    assert.ok(r.notices.some((m) => m.includes('Waiting for a sync')));

    await sync.runIfIdle(); // the vault settling, during the pass
    assert.equal(r.calls.pass, 1, 'an unattended one was turned away silently');

    release(emptyReport());
    await first;
  });

  it('a hint arriving mid-pass is answered by one more pass, however many arrive (issue #529)', async () => {
    const releases: (() => void)[] = [];
    const r = rig({
      runPass: () => new Promise((resolve) => releases.push(() => resolve(emptyReport()))),
    });
    const sync = openSyncCoordinator(r.deps);

    const first = sync.run();
    sync.hint();
    sync.hint();
    assert.equal(releases.length, 1, 'it waits: one pass at a time');

    releases[0]!();
    await first;
    await flush();
    assert.equal(releases.length, 2, 'the running pass had already read the tree, so it is not the answer');

    releases[1]!();
    await flush();
    assert.equal(releases.length, 2, 'and one pass answered both');
    assert.equal(r.notices.length, 1, 'only the pass a person asked for says nothing changed');
  });

  it('a hint waits for any operation, not only a sync', async () => {
    const r = rig();
    const sync = openSyncCoordinator(r.deps);
    assert.ok(r.deps.gate.tryBegin('sharing the folder'));
    sync.hint();
    await flush();
    assert.equal(r.calls.pass, 0);
    r.deps.gate.end();
    await flush();
    assert.equal(r.calls.pass, 1);
  });

  it('a waiting hint lets the operation start its own pass first, as a reset does', async () => {
    const r = rig();
    const sync = openSyncCoordinator(r.deps);
    assert.ok(r.deps.gate.tryBegin('a reset'));
    sync.hint();
    r.deps.gate.end();
    await sync.run();
    assert.ok(!r.notices.some((m) => m.includes('Waiting for')), 'the upload was not turned away');
    await flush();
    assert.equal(r.calls.pass, 2, 'and the hint is still answered');
  });

  it('a hint waiting when the plugin unloads starts nothing', async () => {
    const r = rig();
    const sync = openSyncCoordinator(r.deps);
    assert.ok(r.deps.gate.tryBegin('a sync'));
    sync.hint();
    sync.stop();
    r.deps.gate.end();
    await flush();
    assert.equal(r.calls.pass, 0);
  });

  it('a hint to a locked session asks for nothing and says nothing', async () => {
    const r = rig();
    r.setState('locked');
    openSyncCoordinator(r.deps).hint();
    await flush();
    assert.equal(r.calls.unlock, 0);
    assert.deepEqual([r.phases, r.notices], [[], []]);
  });

  it('the manual path prompts when locked and then runs', async () => {
    const r = rig();
    r.setState('locked');
    const sync = openSyncCoordinator(r.deps);
    await sync.run();
    assert.equal(r.calls.unlock, 1);
    assert.equal(r.calls.pass, 1);
  });

  it('a dismissed passphrase runs nothing', async () => {
    const r = rig({ unlock: async () => false });
    r.setState('locked');
    const sync = openSyncCoordinator(r.deps);
    await sync.run();
    assert.equal(r.calls.pass, 0);
    assert.deepEqual(r.phases, [], 'no phase was set');
  });

  it('an unlock error renders as a failed pass', async () => {
    const r = rig({
      unlock: async () => { throw new Error('wrong passphrase'); },
    });
    r.setState('locked');
    const sync = openSyncCoordinator(r.deps);
    await sync.run();
    const failed = r.phases.at(-1) as { kind: string; message: string };
    assert.equal(failed.kind, 'failed');
    assert.equal(failed.message, 'wrong passphrase');
  });

  it('says so when there is no connection yet', async () => {
    const r = rig();
    r.setState('none');
    const sync = openSyncCoordinator(r.deps);
    await sync.run();
    assert.ok(r.notices.some((m) => m.includes('not connected')));
    assert.equal(r.calls.pass, 0);
  });

  it('a sync and a share operation cannot run at the same time', async () => {
    // The review's #8b: four re-entry guards, each guarding only its own module. A push
    // hint arriving between `leave/begin` and `finalize-leave` used to start a sync whose
    // engine met interior names with no key — the sync's guard did not know the share
    // flow's was held. One gate is now shared by both, so the second coordinator refuses.
    const gate = openGate();
    const r = rig({ gate });
    const sync = openSyncCoordinator(r.deps);

    // The share flow holds the gate; the sync is the latecomer.
    const shareNotices: string[] = [];
    let releaseShare!: () => void;
    const share = openShareFlow({
      gate,
      list: async () => ({ joined: [], invitations: [] }),
      share: () => new Promise((resolve) => (releaseShare = () => resolve({ shareId: 's' }))),
      invite: async () => undefined,
      accept: async () => undefined,
      decline: async () => undefined,
      leave: async () => ({ ended: false }),
      members: async () => [],
      remove: async () => ({ outcome: 'revoked' as const }),
      syncedPaths: () => ['Team'],
      folders: () => ['Team'],
      notify: (m) => shareNotices.push(m),
      done: () => undefined,
      remembered: () => undefined,
      remember: () => undefined,
      syncSoon: () => sync.soon(),
    });

    // Hold the gate with a slow share operation, then try to sync.
    const sharing = share.share('Team');
    await sync.runIfIdle(); // the vault settling mid-operation
    assert.equal(r.calls.pass, 0, 'the sync yielded to the operation in flight');

    releaseShare();
    await sharing;
  });
});

describe('a pass that met a failure which ends by itself (issue #532)', () => {
  beforeEach(() => mock.timers.enable({ apis: ['setTimeout'] }));
  afterEach(() => mock.timers.reset());
  const settle = () => new Promise<void>((r) => setImmediate(r));
  const refused = { errors: [{ path: 'a.md', message: '503 backup_in_progress', transient: true }] };

  it('is followed by another until one meets none, saying the failure once', async () => {
    const answers = [emptyReport(refused), emptyReport(refused), emptyReport({ pushed: [{ path: 'a.md' }] })];
    let passes = 0;
    const r = rig({ runPass: async () => answers[passes++] ?? emptyReport() });
    openSyncCoordinator(r.deps).hint();
    await settle();

    mock.timers.tick(RETRY_MS - 1);
    await settle();
    assert.equal(passes, 1, 'not before the minute is out');
    mock.timers.tick(1);
    await settle();
    assert.equal(passes, 2);
    mock.timers.tick(RETRY_MS * 2 - 1);
    await settle();
    assert.equal(passes, 2, 'the second wait is twice the first');
    mock.timers.tick(1);
    await settle();
    assert.equal(passes, 3);
    mock.timers.tick(RETRY_MS * 5);
    await settle();
    assert.equal(passes, 3, 'and it stops once a pass went through');
    assert.equal(r.notices.filter((n) => n.includes('backup_in_progress')).length, 1);
  });

  it('is followed by another when the whole pass failed that way', async () => {
    let passes = 0;
    const r = rig({
      runPass: async () => {
        if (++passes === 1) throw new ApiError(503, 'backup_in_progress', '');
        return emptyReport();
      },
    });
    await openSyncCoordinator(r.deps).run();
    mock.timers.tick(RETRY_MS);
    await settle();
    assert.equal(passes, 2);
  });

  it('is followed by nothing when the failure would only be met again', async () => {
    let passes = 0;
    const r = rig({
      runPass: async () => {
        if (++passes === 1) return emptyReport({ errors: [{ path: 'a.md', message: '413 frozen' }] });
        throw new ApiError(413, 'frozen', '');
      },
    });
    const sync = openSyncCoordinator(r.deps);
    await sync.run();
    mock.timers.tick(RETRY_MS * 5);
    await settle();
    assert.equal(passes, 1);
    await sync.run();
    mock.timers.tick(RETRY_MS * 5);
    await settle();
    assert.equal(passes, 2);
  });

  it('gives up after a while, and begins again when a person asks', async () => {
    let passes = 0;
    const r = rig({
      runPass: async () => {
        passes++;
        return emptyReport(refused);
      },
    });
    const sync = openSyncCoordinator(r.deps);
    const wait = async (): Promise<void> => {
      for (let i = 0; i < RETRIES * 2; i++) {
        mock.timers.tick(RETRY_MS * 2 ** RETRIES);
        await settle();
      }
    };
    sync.hint();
    await settle();
    await wait();
    assert.equal(passes, 1 + RETRIES);
    await sync.run();
    await wait();
    assert.equal(passes, 2 * (1 + RETRIES));
  });

  it('is not used up by passes something else started, as typing through a backup does', async () => {
    let passes = 0;
    const r = rig({
      runPass: async () => {
        passes++;
        return emptyReport(refused);
      },
    });
    const sync = openSyncCoordinator(r.deps);
    for (let i = 0; i < RETRIES * 2; i++) await sync.runIfIdle();
    mock.timers.tick(RETRY_MS);
    await settle();
    assert.equal(passes, RETRIES * 2 + 1);
  });

  it('gives its place to a pass that starts first', async () => {
    let passes = 0;
    const r = rig({ runPass: async () => emptyReport(++passes === 1 ? refused : {}) });
    const sync = openSyncCoordinator(r.deps);
    await sync.run();
    await sync.run();
    mock.timers.tick(RETRY_MS * 5);
    await settle();
    assert.equal(passes, 2);
  });

  it('starts nothing once the plugin unloads, during the pass or after it', async () => {
    for (const during of [true, false]) {
      let passes = 0;
      const r = rig({
        runPass: async () => {
          passes++;
          if (during) sync.stop();
          return emptyReport(refused);
        },
      });
      const sync = openSyncCoordinator(r.deps);
      await sync.run();
      sync.stop();
      mock.timers.tick(RETRY_MS * 5);
      await settle();
      assert.equal(passes, 1);
    }
  });
});

/**
 * What a pass nobody asked for is allowed to say (issue #238).
 *
 * Automatic syncing turned every one of these sentences from something a person met once, having
 * pressed a button, into something that can arrive every few seconds for as long as the vault is being
 * edited. The rule is that an unattended pass reports **outcomes**, never its own preconditions: a
 * conflict, an error and an account state are told either way, because nothing else on any screen would
 * mention them (D-124); "not connected" and "locked" are told to nobody, because the ribbon and the
 * status bar already say exactly that, permanently and without interrupting.
 */
describe('an unattended pass and its silences', () => {
  it('says nothing about not being connected — the ribbon already does', async () => {
    // The regression this pins: the notice was raised before the attended check, so an installed but
    // unconnected vault answered every edit with it, five seconds later, for ever.
    const r = rig();
    r.setState('none');
    const sync = openSyncCoordinator(r.deps);

    await sync.runIfIdle();
    assert.equal(r.notices.length, 0, 'nobody asked, so there is nobody to tell');

    await sync.run();
    assert.ok(r.notices.some((m) => m.includes('not connected')), 'but a person who pressed it is told');
  });

  it('says nothing about being locked either, and never asks for the passphrase', async () => {
    const r = rig();
    r.setState('locked');
    const sync = openSyncCoordinator(r.deps);

    await sync.runIfIdle();

    assert.deepEqual(r.notices, [], 'the phase says `locked` on every surface that renders one');
    assert.equal(r.calls.unlock, 0, 'and a background pass must never put a prompt in front of somebody');
    assert.equal(r.calls.pass, 0);
  });

  it('says nothing when a pass moved nothing', async () => {
    const r = rig();
    const sync = openSyncCoordinator(r.deps);

    await sync.runIfIdle();

    assert.deepEqual(r.notices, [], '"nothing changed" every few seconds teaches somebody to ignore notices');
    assert.equal(r.calls.pass, 1, 'the pass still ran');
  });

  it('still tells a person what needs them, asked for or not', async () => {
    // The half that must not be silenced. Each of these is the only place it would be said.
    const r = rig({
      runPass: async () =>
        emptyReport({
          conflicts: [{ path: 'note.md', conflictPath: 'note (conflict).md' }],
          errors: [{ path: 'broken.md', message: 'the disk refused it' }],
          events: [{ type: 'account_frozen' } as SyncReport['events'][number]],
        }),
    });
    const sync = openSyncCoordinator(r.deps);

    await sync.runIfIdle();

    assert.ok(r.notices.some((m) => m.includes('note (conflict).md')), 'a conflict is told (D-124)');
    assert.ok(r.notices.some((m) => m.includes('the disk refused it')), 'so is a file that failed');
    assert.ok(r.notices.some((m) => m.toLowerCase().includes('limit')), 'so is an account that stopped accepting');
  });

  it('tells a file that keeps failing once, and again when it comes back (issue #529)', async () => {
    const broken = emptyReport({ errors: [{ path: 'a.md', message: 'too large' }] });
    let report = broken;
    const r = rig({ runPass: async () => report });
    const sync = openSyncCoordinator(r.deps);
    const told = () => r.notices.filter((m) => m.includes('a.md')).length;

    await sync.runIfIdle();
    const first = r.notices.length;
    await sync.runIfIdle();
    assert.equal(r.notices.length, first, 'nor is the count of what failed');
    assert.equal(told(), 1, 'every reconnect brings a pass, and this is not news to anybody');

    await sync.run();
    assert.equal(told(), 2, 'a person who pressed the button is told');

    report = emptyReport();
    await sync.runIfIdle();
    report = broken;
    await sync.runIfIdle();
    assert.equal(told(), 3, 'broken again is news again');
  });

  it('tells a pass that keeps failing the same way once', async () => {
    const r = rig({ runPass: async () => { throw new Error('over_quota'); } });
    const sync = openSyncCoordinator(r.deps);
    await sync.runIfIdle();
    await sync.runIfIdle();
    assert.equal(r.notices.length, 1);
  });

  it('says what it did when a person pressed it, even if that is nothing', async () => {
    const r = rig();
    const sync = openSyncCoordinator(r.deps);

    await sync.run();

    assert.ok(r.notices.some((m) => m.includes('nothing changed')), 'a press deserves an answer');
  });
});
