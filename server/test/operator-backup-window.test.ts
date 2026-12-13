/**
 * The backup window over HTTP: what it refuses, and what it lets through (D-114, D-142).
 *
 * `backup.test.ts` proves the window opens and closes around the legs; this suite proves what a client
 * meets while it is open. Content writes are refused. A token refresh, a vault login and a console
 * sign-in are not — refusing those kept a device from reading, and the operator out of the console,
 * for the length of a backup.
 *
 * The window is opened the way a backup opens it, by holding the interlock, so no dump is taken and
 * nothing is written to a backup destination.
 *
 * Sorts after `auth.test.ts`, which must meet a database nobody has claimed the administrator of
 * (AGENTS.md): this suite claims it. Needs the development database: `npm run db:reset` first.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { issueRefreshToken } from '../src/auth/service.js';
import { loadConfig } from '../src/config.js';
import { connect, type Db } from '../src/db.js';
import { holdForBackup, type BackupHold } from '../src/interlock.js';
import { aDevice, aVaultAccount, claimSeededAdmin, deviceToken, SEEDED_ADMIN_ID } from './support/accounts.js';

let db: Db;
let app: FastifyInstance;
let accountLogin: string;
let deviceId: string;
let refresh: string;
let access: string;
const adminId = SEEDED_ADMIN_ID;

before(async () => {
  db = connect(loadConfig().databaseUrl);
  await claimSeededAdmin(db);
  app = await buildApp(db, loadConfig());

  const account = await aVaultAccount(db);
  accountLogin = account.login;
  deviceId = await aDevice(db, account.id, { name: 'phone', platform: 'android' });
  refresh = await issueRefreshToken(db, deviceId);
  access = deviceToken(app, account.id, deviceId);
});

after(async () => {
  await app.close();
  await db.close();
});

/** Run `fn` with the window open, exactly as a backup holds it, and shut it whatever happens. */
const duringABackup = (fn: (hold: BackupHold) => Promise<void>): Promise<void> =>
  db.session(async (lock) => {
    const hold = await holdForBackup(lock, 5_000);
    assert.ok(hold, 'the window opened');
    try {
      await fn(hold);
    } finally {
      await hold.release();
    }
  });

const post = (url: string, payload: object, headers: Record<string, string> = {}) =>
  app.inject({ method: 'POST', url, payload, headers });

describe('the backup window', () => {
  it('refuses a content write, and says why', async () => {
    await duringABackup(async () => {
      const r = await post('/vaults', { id: '00000000-0000-0000-0000-0000000000aa', name_enc: 'AA==' }, {
        authorization: `Bearer ${access}`,
      });
      assert.equal(r.statusCode, 503);
      assert.equal(r.json().error, 'backup_in_progress');
    });
  });

  // The session routes, each answered on its merits. A wrong credential is answered as one: the
  // window never saw the request, which is the point.
  const sessions: { why: string; url: string; payload: () => object; status: number; error?: string }[] = [
    {
      why: 'a token refresh, so a device whose token expires can go on reading',
      url: '/auth/refresh',
      payload: () => ({ refresh }),
      status: 200,
    },
    {
      why: 'a console sign-in, so the operator can see what is happening',
      url: '/auth/console',
      payload: () => ({ login: 'admin', password: 'not the password at all' }),
      status: 401,
      error: 'invalid_credentials',
    },
    {
      why: 'a vault login',
      url: '/auth/login',
      payload: () => ({ login: accountLogin, auth_secret: 'wrong', device_id: deviceId }),
      status: 401,
      error: 'invalid_credentials',
    },
  ];
  for (const s of sessions) {
    it(`lets through ${s.why}`, async () => {
      await duringABackup(async () => {
        const r = await post(s.url, s.payload());
        assert.equal(r.statusCode, s.status, r.body);
        if (s.error) assert.equal(r.json().error, s.error);
      });
    });
  }

  // The copy is taken and the run is being written down: the row may already say `ok` (issue #536).
  describe('once the copy is taken, and the run is still being written down', () => {
    const operator = async () => ({
      authorization: `Bearer ${deviceToken(app, adminId, await aDevice(db, adminId))}`,
    });

    it('lets content through', async () => {
      await duringABackup(async (hold) => {
        hold.closeWindow();
        const r = await post('/vaults', {}, { authorization: `Bearer ${access}` });
        assert.equal(r.statusCode, 400, `answered on its merits: ${r.body}`);
      });
    });

    it('still answers a second backup at once, rather than leaving it to wait for the lock', async () => {
      const headers = await operator();
      await duringABackup(async (hold) => {
        hold.closeWindow();
        const r = await post('/admin/backups', {}, headers);
        assert.equal(r.statusCode, 409, r.body);
        assert.equal(r.json().error, 'backup_in_progress');
      });
    });

    // A restore stops the server, and one stopped before the record is written leaves a good copy that
    // says it was interrupted. Removing a copy and verifying one write to the same place.
    for (const { what, method, url } of [
      { what: 'a restore', method: 'POST', url: '/admin/backups/999999/restore' },
      { what: 'a verify', method: 'POST', url: '/admin/backups/999999/verify' },
      { what: 'a removal', method: 'DELETE', url: '/admin/backups/999999' },
    ] as const) {
      it(`keeps ${what} waiting, and answers it when the run is written down`, async () => {
        const headers = await operator();
        let answered = false;
        let asked!: Promise<{ statusCode: number; body: string }>;
        await duringABackup(async (hold) => {
          hold.closeWindow();
          asked = app.inject({ method, url, headers }).then((r) => {
            answered = true;
            return r;
          });
          await new Promise((resolve) => setTimeout(resolve, 150));
          assert.equal(answered, false, 'it waits while the run is being written down');
        });
        const r = await asked;
        assert.equal(r.statusCode, 404, `and then answers on its merits: ${r.body}`);
      });
    }
  });

  it('answers a refresh as before once the window has closed', async () => {
    const r = await post('/auth/refresh', { refresh });
    assert.equal(r.statusCode, 200, r.body);
  });
});
