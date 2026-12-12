/**
 * One question, however many need the answer.
 *
 * The defect was two windows: a sync asked for the passphrase itself while a screen asked through the
 * plugin, and answering one left the other on the screen (issue #527). So what is pinned here is how
 * many times a person is asked — including in the stretch after they have answered and before the
 * session is open, where a second question looks just as much like the first one not having worked.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { SyncReport } from '../src/engine/engine.js';
import { openGate } from '../src/gate.js';
import { openSyncCoordinator } from '../src/sync.js';
import { openUnlock, type UnlockDeps } from '../src/unlock.js';

const flush = () => new Promise<void>((r) => setTimeout(r, 0));

/** A window a test answers by hand, and a login it lets through by hand. */
const rig = (over: Partial<UnlockDeps> = {}) => {
  const windows: ((passphrase: string | undefined) => void)[] = [];
  const logins: (() => void)[] = [];
  const opened: string[] = [];
  const unlock = openUnlock({
    reachable: async () => {},
    askPassphrase: () => new Promise((resolve) => windows.push(resolve)),
    open: (passphrase) =>
      new Promise((resolve) => {
        logins.push(() => {
          opened.push(passphrase);
          resolve();
        });
      }),
    ...over,
  });
  return { unlock, windows, logins, opened };
};

describe('unlocking', () => {
  it('asks once when a sync and a screen both need the session (issue #527)', async () => {
    const r = rig();
    let passes = 0;
    const sync = openSyncCoordinator({
      gate: openGate(),
      sessionState: () => (r.opened.length ? 'open' : 'locked'),
      unlock: r.unlock,
      runPass: async () => {
        passes++;
        return {
          scanned: 1, pushed: [], pulled: [], matched: [], conflicts: [], renamed: [], deleted: [], removed: [],
          quarantined: [], vanished: [], unreadable: [], errors: [], events: [],
        } satisfies SyncReport;
      },
      setPhase: () => {},
      notify: () => {},
    });

    const screen = r.unlock();
    const pass = sync.run();
    await flush();
    assert.equal(r.windows.length, 1, 'one window, not one each');

    r.windows[0]!('phrase');
    await flush();
    r.logins[0]!();
    assert.equal(await screen, true, 'the screen gets its session');
    await pass;
    assert.equal(passes, 1, 'and the sync runs');
    assert.deepEqual(r.opened, ['phrase'], 'from one unlock');
  });

  it('does not ask again while the answer is still opening the session', async () => {
    const r = rig();
    const first = r.unlock();
    await flush();
    r.windows[0]!('phrase');
    await flush();

    const second = r.unlock();
    await flush();
    assert.equal(r.windows.length, 1);

    r.logins[0]!();
    assert.deepEqual(await Promise.all([first, second]), [true, true]);
  });

  it('a dismissed question is an answer for everybody waiting, and the next caller is asked afresh', async () => {
    const r = rig();
    const waiting = [r.unlock(), r.unlock()];
    await flush();
    r.windows[0]!(undefined);
    assert.deepEqual(await Promise.all(waiting), [false, false]);
    assert.equal(r.logins.length, 0, 'nothing was opened');

    void r.unlock();
    await flush();
    assert.equal(r.windows.length, 2);
  });

  it('a passphrase that opens nothing fails everybody waiting, and does not block the next try', async () => {
    const r = rig({
      open: async () => {
        throw new Error('that passphrase does not open this account');
      },
    });
    const waiting = Promise.allSettled([r.unlock(), r.unlock()]);
    await flush();
    r.windows[0]!('wrong');
    assert.deepEqual((await waiting).map((w) => w.status), ['rejected', 'rejected']);

    r.unlock().catch(() => undefined);
    await flush();
    assert.equal(r.windows.length, 2);
  });

  it('asks nothing while the server cannot be reached (#440)', async () => {
    const r = rig({
      reachable: async () => {
        throw new Error('the server cannot be reached');
      },
    });
    await assert.rejects(r.unlock(), /cannot be reached/);
    assert.equal(r.windows.length, 0, 'no passphrase typed for nothing');
    await assert.rejects(r.unlock(), /cannot be reached/);
    assert.equal(r.windows.length, 0, 'and the next attempt is just as cheap');
  });
});
