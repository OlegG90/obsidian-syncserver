/**
 * What a share that is over may still hold, which is nothing of the folder it was about.
 *
 * The row of an ended share stays, so that somebody who was offline still learns of it (D-44).
 * It also names the folder it was rooted at, and that name outlived its use: the folder could be
 * deleted like any other, and then never leave the trash. Emptying the trash failed whole on it,
 * and so did every pass of the collector.
 *
 * A suite of its own because the collector works on the whole database: each test here asks about
 * its own rows and never about the counts of a pass. It sorts after `auth.test.ts`, which has to
 * meet a database no other suite has claimed, because `openWorld` claims the seeded administrator.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { openStore } from '../src/blobs/store.js';
import { runCollector } from '../src/collector.js';
import { loadConfig } from '../src/config.js';
import {
  activeShare,
  auth,
  b64,
  closeWorld,
  createFile,
  createNode,
  finalize,
  leaveBegin,
  openShare,
  openWorld,
  sha,
  sharedWith,
  theirReplicaNodes,
  trashNode,
  w,
} from './support/shares.js';

before(() => openWorld('shares-trash'));
after(closeWorld);

const collect = () => runCollector(w.db, openStore(w.store), loadConfig());

const emptyTrash = () =>
  w.app.inject({ method: 'DELETE', url: `/vaults/${w.vaultId}/trash`, headers: auth() });

const exists = async (nodeId: string): Promise<boolean> =>
  (await w.db.one(`SELECT 1 AS x FROM nodes WHERE vault_id = $1 AND id = $2`, [w.vaultId, nodeId])) !== undefined;

const shareRow = (shareId: string) =>
  w.db.one<{ state: string; folder: string | null }>(
    `SELECT state::text AS state, subtree_node_id AS folder FROM shares WHERE id = $1`,
    [shareId],
  );

const folderOf = async (shareId: string): Promise<string> => (await shareRow(shareId))!.folder!;

/** The initiator ends the share and converts their own copy back, as their client would. */
const endByInitiator = async (shareId: string): Promise<void> => {
  assert.equal((await leaveBegin(shareId, w.access)).statusCode, 200);
  const marked = await w.db.query<{ id: string }>(`SELECT id FROM nodes WHERE vault_id = $1 AND share_id = $2`, [
    w.vaultId,
    shareId,
  ]);
  const nodes = marked.map(({ id }) => ({
    node_id: id, name_enc: b64(id), name_hmac: sha(Buffer.from(id)), name_key_id: w.vaultKeyId,
  }));
  const done = await finalize(shareId, nodes, w.access);
  assert.equal(done.statusCode, 204, done.body);
};

/** Move a share's end far enough into the past for the journal to have forgotten it. */
const endedLongAgo = (shareId: string) =>
  w.db.query(`UPDATE shares SET terminal_at = now() - make_interval(secs => $2::double precision) WHERE id = $1`, [
    shareId,
    loadConfig().limits.journalTtlSeconds + 60,
  ]);

describe('the folder of a share that is over', () => {
  it('leaves with the rest of the trash when the trash is emptied', async () => {
    const shareId = await activeShare('emptied');
    const folder = await folderOf(shareId);
    await endByInitiator(shareId);
    const file = await createFile(folder, 'note', 'a note beside the share', w.vaultKeyId);
    await trashNode(file.nodeId);
    await trashNode(folder);

    const r = await emptyTrash();
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(await exists(folder), false);
    assert.equal(await exists(file.nodeId), false);
    assert.deepEqual(await shareRow(shareId), { state: 'ended', folder: null }, 'the news of the ending stays (D-44)');
  });

  it('does not stop the collector', async () => {
    const shareId = await activeShare('collected');
    const folder = await folderOf(shareId);
    await endByInitiator(shareId);
    await trashNode(folder);

    await collect();
    assert.equal(await exists(folder), false, 'an empty folder in the trash has nothing left to restore');
  });

  it('does not stop a reset of the vault it was in', async () => {
    const shareId = await activeShare('reset');
    const folder = await folderOf(shareId);
    await endByInitiator(shareId);

    const r = await w.app.inject({ method: 'POST', url: `/vaults/${w.vaultId}/reset`, headers: auth() });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(await exists(folder), false);
  });

  it('can be thrown away before the other participant has converted their copy', async () => {
    const { shareId, folder, inside } = await sharedWith('early');
    assert.equal((await leaveBegin(shareId, w.access)).statusCode, 200);
    await trashNode(inside);
    await trashNode(folder);
    assert.equal((await emptyTrash()).statusCode, 200);
    assert.equal(await exists(folder), false);

    // Both departures still finish: theirs with everything they hold, the initiator's with nothing.
    const theirs = await finalize(shareId, await theirReplicaNodes(shareId));
    assert.equal(theirs.statusCode, 204, theirs.body);
    const own = await finalize(shareId, [], w.access);
    assert.equal(own.statusCode, 204, own.body);
  });

  it('can be deleted when the share was cancelled before anybody joined', async () => {
    const folder = await createNode('folder', 'cancelled');
    const shareId = (await openShare(folder)).json().share_id;
    const cancelled = await w.app.inject({ method: 'POST', url: `/shares/${shareId}/cancel`, headers: auth() });
    assert.equal(cancelled.statusCode, 204, cancelled.body);

    await trashNode(folder);
    assert.equal((await emptyTrash()).statusCode, 200);
    assert.equal(await exists(folder), false);
  });
});

describe('the row of a share that is over', () => {
  it('is collected once the journal has forgotten the ending and nobody holds a copy', async () => {
    const shareId = await activeShare('forgotten');
    await endByInitiator(shareId);

    await collect();
    assert.ok(await shareRow(shareId), 'a fresh ending is still news to somebody offline');

    await endedLongAgo(shareId);
    await collect();
    assert.equal(await shareRow(shareId), undefined);
  });

  it('is collected the same way when the share was cancelled', async () => {
    const shareId = (await openShare(await createNode('folder', 'never-opened'))).json().share_id;
    const cancelled = await w.app.inject({ method: 'POST', url: `/shares/${shareId}/cancel`, headers: auth() });
    assert.equal(cancelled.statusCode, 204, cancelled.body);
    await endedLongAgo(shareId);

    await collect();
    assert.equal(await shareRow(shareId), undefined);
  });

  it('waits for a participant who has not converted their copy, however long ago it ended', async () => {
    const { shareId } = await sharedWith('owed');
    await endByInitiator(shareId);
    await endedLongAgo(shareId);

    await collect();
    assert.ok(await shareRow(shareId), 'their names are still under the share key this row hands them');

    const theirs = await finalize(shareId, await theirReplicaNodes(shareId));
    assert.equal(theirs.statusCode, 204, theirs.body);
    await collect();
    assert.equal(await shareRow(shareId), undefined, 'and once they have, their membership goes with it');
  });
});
