/**
 * Deleting an account that started shares other people were in.
 *
 * A suite of its own because the account it deletes is the world's initiator, and a world can
 * lose its initiator only once. It sorts after `auth.test.ts`, which has to meet a database no
 * other suite has claimed, because `openWorld` claims the seeded administrator.
 *
 * The scenario is the one that failed live: an account shared folders, the other participant
 * left, and the account could then not be deleted at all. An unanswered invitation rides along,
 * because ending a share used to try to start a departure for somebody who had never joined.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { aDevice, deviceToken, SEEDED_ADMIN_ID } from './support/accounts.js';
import {
  b64,
  closeWorld,
  finalize,
  invitedShare,
  inviteTo,
  makeAccount,
  openWorld,
  sha,
  sharedWith,
  theirCopyOf,
  theirReplicaNodes,
  w,
} from './support/shares.js';

let asAdmin: () => { authorization: string };

before(async () => {
  await openWorld('shares-deletion');
  const token = deviceToken(w.app, SEEDED_ADMIN_ID, await aDevice(w.db, SEEDED_ADMIN_ID));
  asAdmin = () => ({ authorization: `Bearer ${token}` });
});
after(closeWorld);

const advance = () =>
  w.app.inject({ method: 'POST', url: `/admin/accounts/${w.userId}/deletion`, headers: asAdmin() });

describe('deleting an account whose shares had other people in them', () => {
  let joined: Awaited<ReturnType<typeof sharedWith>>;
  let invited: Awaited<ReturnType<typeof invitedShare>>;

  /** A third account, in `joined` beside the stranger — the one deleted first. */
  let third: { id: string; access: string };

  before(async () => {
    joined = await sharedWith('joined');
    invited = await invitedShare('invited');

    third = await makeAccount('third');
    const vaultId = randomUUID();
    const as = { authorization: `Bearer ${third.access}` };
    const created = await w.app.inject({
      method: 'POST', url: '/vaults', headers: as, payload: { id: vaultId, name_enc: b64('third vault') },
    });
    assert.equal(created.statusCode, 201, created.body);
    const key = (await w.db.one<{ id: string }>(`SELECT vault_key_id AS id FROM vaults WHERE id = $1`, [vaultId]))!.id;
    assert.equal((await inviteTo(joined.shareId, third.id)).statusCode, 204);
    const r = await w.app.inject({
      method: 'POST', url: `/shares/${joined.shareId}/join`, headers: as,
      payload: {
        vault_id: vaultId, parent_id: created.json().root_node_id,
        name_enc: b64('their copy'), name_hmac: sha(Buffer.from('their copy')), name_key_id: key,
      },
    });
    assert.equal(r.statusCode, 201, r.body);
  });

  it('takes a participant who stopped using the server, and the share carries on without them', async () => {
    // The other half of the same request: an account that only JOINED somebody's share. Its
    // copy goes with it, and nobody else is waited on — but its membership has to finish too,
    // or the share it was in refuses to let the row go while the share still lives.
    const r = await w.app.inject({ method: 'POST', url: `/admin/accounts/${third.id}/deletion`, headers: asAdmin() });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().finished, true, r.body);

    assert.equal(await w.db.one(`SELECT 1 AS x FROM users WHERE id = $1`, [third.id]), undefined);
    const share = await w.db.one<{ state: string }>(`SELECT state::text AS state FROM shares WHERE id = $1`, [
      joined.shareId,
    ]);
    assert.equal(share!.state, 'active', 'two people are still in it');
    const stranger = await w.db.one<{ left: string | null; fin: string | null }>(
      `SELECT left_at AS left, finalization_started_at AS fin FROM share_members WHERE share_id = $1 AND user_id = $2`,
      [joined.shareId, w.strangerId],
    );
    assert.equal(stranger!.fin, null, 'and the stranger is still a live participant');
  });

  it('takes somebody who was invited and never answered, and leaves the shares alone', async () => {
    // An invitation is not a departure to make. Treated as one it refused the deletion where
    // others had joined, and ended the share for its initiator where nobody had yet.
    const asked = await makeAccount('asked');
    for (const { shareId } of [joined, invited]) assert.equal((await inviteTo(shareId, asked.id)).statusCode, 204);

    const r = await w.app.inject({ method: 'POST', url: `/admin/accounts/${asked.id}/deletion`, headers: asAdmin() });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().finished, true, r.body);
    const states = await w.db.query<{ state: string }>(`SELECT state::text AS state FROM shares WHERE id = ANY($1::uuid[])`, [
      [joined.shareId, invited.shareId],
    ]);
    assert.deepEqual(states.map((s) => s.state), ['active', 'active']);
  });

  it('waits for the participant who joined, and only for them', async () => {
    const r = await advance();
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().finished, false, 'somebody still holds a copy named under the share');
    assert.deepEqual(
      (r.json().awaiting as { shareId: string }[]).map((a) => a.shareId),
      [joined.shareId],
      'an invitation nobody answered has no copy to convert, so it is waited on by nobody',
    );
  });

  it('finishes once they have converted their copy, taking its shares with it', async () => {
    const theirs = await theirCopyOf(joined.inside);
    const done = await finalize(joined.shareId, await theirReplicaNodes(joined.shareId));
    assert.equal(done.statusCode, 204, done.body);

    const r = await advance();
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().finished, true, r.body);

    assert.equal(await w.db.one(`SELECT 1 AS x FROM users WHERE id = $1`, [w.userId]), undefined);
    assert.equal(
      await w.db.one(`SELECT 1 AS x FROM shares WHERE id = ANY($1::uuid[])`, [[joined.shareId, invited.shareId]]),
      undefined,
      'both shares went with the account that started them',
    );
    const kept = await w.db.one<{ share: string | null }>(
      `SELECT share_id AS share FROM nodes WHERE vault_id = $1 AND id = $2`,
      [w.strangerVaultId, theirs],
    );
    assert.ok(kept, 'the participant keeps the copy they converted (SH-05)');
    assert.equal(kept!.share, null, 'as an ordinary private folder');
  });
});
