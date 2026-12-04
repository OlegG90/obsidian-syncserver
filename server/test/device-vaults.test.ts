/**
 * A device is a vault connected on a machine (#364, D-139, revising AC-13).
 *
 * The server learns which vault a device syncs the first time the device makes or opens one, never moves it
 * afterwards, and revokes the devices of a vault when the vault is removed. Needs the development
 * database: `npm run db:reset` first.
 *
 * **Claims the seeded administrator**, so the first-run guard does not answer every request the same way —
 * which is why this file sorts after `auth.test.ts`, whose first-run tests would otherwise be gone (AGENTS.md).
 */
import { aDevice as insertDevice, aVaultAccount, claimSeededAdmin, deviceToken, TEST_AUTH_SECRET } from './support/accounts.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { connect, type Db } from '../src/db.js';
import { testStore } from './support/store.js';

const STORE = testStore('device-vaults');
const cfg = { ...loadConfig(), blobStorePath: STORE };

let db: Db;
let app: FastifyInstance;

/** A vault account with no vault yet. */
const anAccount = async (): Promise<string> => (await aVaultAccount(db)).id;

/** A device of that account, and a token for it. */
const aDevice = async (userId: string, name: string): Promise<{ id: string; auth: { authorization: string } }> => {
  const id = await insertDevice(db, userId, { name, platform: 'desktop' });
  return { id, auth: { authorization: `Bearer ${deviceToken(app, userId, id)}` } };
};

const aVault = async (auth: { authorization: string }): Promise<string> => {
  const id = randomUUID();
  const out = await app.inject({ method: 'POST', url: '/vaults', headers: auth, payload: { id, name_enc: 'AAAA' } });
  assert.equal(out.statusCode, 201, out.body);
  return id;
};

const vaultOf = async (deviceId: string): Promise<string | null> =>
  (await db.one<{ vault: string | null }>(`SELECT vault_id::text AS vault FROM devices WHERE id = $1`, [deviceId]))!.vault;

before(async () => {
  db = connect(cfg.databaseUrl);
  app = await buildApp(db, cfg);
  // Claimed so the first-run guard does not answer every request the same way.
  await claimSeededAdmin(db);
});

after(async () => {
  await app.close();
  await db.close();
  await rm(STORE, { recursive: true, force: true });
});

describe('the vault a device syncs', () => {
  it('is learned the first time the device makes or opens a vault, and listed with it', async () => {
    const user = await anAccount();
    const desktop = await aDevice(user, 'desktop');
    const notes = await aVault(desktop.auth);
    assert.equal(await vaultOf(desktop.id), notes, 'making a vault is choosing it');

    const laptop = await aDevice(user, 'laptop');
    assert.equal(await vaultOf(laptop.id), null, 'a device that has chosen nothing belongs to none');
    assert.equal((await app.inject({ method: 'GET', url: `/vaults/${notes}`, headers: laptop.auth })).statusCode, 200);
    assert.equal(await vaultOf(laptop.id), notes);

    const listed = await app.inject({ method: 'GET', url: '/auth/devices', headers: laptop.auth });
    assert.equal((listed.json().devices as { id: string; vault_id: string | null }[]).find((d) => d.id === laptop.id)?.vault_id, notes);
  });

  it('does not move afterwards, whatever the device opens next', async () => {
    const user = await anAccount();
    const laptop = await aDevice(user, 'laptop');
    const notes = await aVault(laptop.auth);
    const other = await aVault(laptop.auth);

    await app.inject({ method: 'GET', url: `/vaults/${notes}`, headers: laptop.auth });
    await app.inject({ method: 'GET', url: `/vaults/${other}`, headers: laptop.auth });
    assert.equal(await vaultOf(laptop.id), notes, 'the first vault is the one it syncs');
  });

  it('is never taken from a vault the account does not own', async () => {
    const owner = await anAccount();
    const theirs = await aVault((await aDevice(owner, 'theirs')).auth);
    const stranger = await aDevice(await anAccount(), 'stranger');

    assert.equal((await app.inject({ method: 'GET', url: `/vaults/${theirs}`, headers: stranger.auth })).statusCode, 404);
    assert.equal(await vaultOf(stranger.id), null);
  });
});

describe('removing a vault', () => {
  it('revokes the devices that synced it, and says how many', async () => {
    const user = await anAccount();
    const laptop = await aDevice(user, 'laptop');
    const phone = await aDevice(user, 'phone');
    const kept = await aVault(laptop.auth);
    const doomed = await aVault(laptop.auth);
    await app.inject({ method: 'GET', url: `/vaults/${kept}`, headers: laptop.auth });
    await app.inject({ method: 'GET', url: `/vaults/${doomed}`, headers: phone.auth });

    const out = await app.inject({ method: 'DELETE', url: `/vaults/${doomed}`, headers: laptop.auth, payload: { auth_secret: TEST_AUTH_SECRET } });
    assert.equal(out.statusCode, 200, out.body);
    assert.equal(out.json().revoked, 1);

    const rows = await db.query<{ id: string; revoked: boolean; vault: string | null }>(
      `SELECT id::text AS id, revoked_at IS NOT NULL AS revoked, vault_id::text AS vault FROM devices WHERE id = ANY($1)`,
      [[laptop.id, phone.id]],
    );
    const byId = new Map(rows.map((r) => [r.id, r]));
    assert.deepEqual(byId.get(phone.id), { id: phone.id, revoked: true, vault: null }, 'revoked, and its link cleared');
    assert.deepEqual(byId.get(laptop.id), { id: laptop.id, revoked: false, vault: kept }, 'a device of another vault is untouched');
  });
});

describe('removing a vault whose device never synced', () => {
  it('revokes the device that made it', async () => {
    const user = await anAccount();
    const unsynced = await aDevice(user, 'unsynced');
    const doomed = await aVault(unsynced.auth);
    const other = await aDevice(user, 'other');

    const out = await app.inject({
      method: 'DELETE', url: `/vaults/${doomed}`, headers: other.auth, payload: { auth_secret: TEST_AUTH_SECRET },
    });
    assert.equal(out.json().revoked, 1, out.body);
    assert.equal((await app.inject({ method: 'GET', url: '/vaults', headers: unsynced.auth })).statusCode, 401, 'signed out');
    assert.equal((await app.inject({ method: 'GET', url: '/vaults', headers: other.auth })).statusCode, 200);
  });
});

/**
 * A device reaches only the vault it syncs (D-140).
 *
 * Encryption already keeps a stolen token from reading anything; what this pins is the rest — another
 * vault of the same account can no longer be listed, written, reset or emptied with it.
 */
describe('a device reaches only its own vault', () => {
  it('is refused another vault of its own account once it has one', async () => {
    const user = await anAccount();
    const laptop = await aDevice(user, 'laptop');
    const notes = await aVault(laptop.auth);
    const other = await aVault(laptop.auth);
    await app.inject({ method: 'GET', url: `/vaults/${notes}`, headers: laptop.auth });

    for (const url of [`/vaults/${other}`, `/vaults/${other}/list`, `/vaults/${other}/trash`]) {
      const out = await app.inject({ method: 'GET', url, headers: laptop.auth });
      assert.equal(out.statusCode, 404, `${url}: ${out.body}`);
    }
    const own = await app.inject({ method: 'GET', url: `/vaults/${notes}/list`, headers: laptop.auth });
    assert.equal(own.statusCode, 200, 'and its own vault is untouched');
  });

  it('still lists and creates the account’s vaults, which choosing one needs', async () => {
    const user = await anAccount();
    const laptop = await aDevice(user, 'laptop');
    const notes = await aVault(laptop.auth);
    await app.inject({ method: 'GET', url: `/vaults/${notes}`, headers: laptop.auth });

    assert.equal((await app.inject({ method: 'GET', url: '/vaults', headers: laptop.auth })).statusCode, 200);
    await aVault(laptop.auth);
  });

  it('removes another vault only with the proof an unlocked device holds', async () => {
    const user = await anAccount();
    const laptop = await aDevice(user, 'laptop');
    const notes = await aVault(laptop.auth);
    const other = await aVault(laptop.auth);
    await app.inject({ method: 'GET', url: `/vaults/${notes}`, headers: laptop.auth });

    const remove = (payload?: object) =>
      app.inject({ method: 'DELETE', url: `/vaults/${other}`, headers: laptop.auth, ...(payload ? { payload } : {}) });

    const bare = await remove();
    assert.equal(bare.statusCode, 403, 'a token alone removes nothing');
    assert.equal(bare.json().error, 'proof_required');
    assert.equal((await remove({ auth_secret: 'not the secret' })).statusCode, 403);
    assert.equal((await remove({ auth_secret: TEST_AUTH_SECRET })).statusCode, 200, 'the account’s own proof does');
  });
});
