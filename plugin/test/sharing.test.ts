/**
 * Sharing a folder, from the side that holds the keys.
 *
 * The plan is asserted apart from the performing, for the reason `rename.ts` established:
 * the decisions are the expensive part to get wrong and the cheap part to check. What is
 * checked here that no server test could see is the **cryptographic** half — that a
 * participant ends up able to read the names and open the bytes, and that the initiator's
 * own root label is left alone.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { newKeypair, openFrom } from '../src/crypto/hpke.js';
import { concat as concatBytes, fromBase64, toBase64, utf8 } from '../src/crypto/bytes.js';
import { decryptName, nameHmac, nameUnder, unwrapContentKey, wrapContentKey } from '../src/crypto/scope.js';
import type { OpenedVault, Scope } from '@syncserver/shared';
import type { FinalizeNode, PreparationEntry } from '../src/api/client.js';
import { VaultScopes, type ShareKeyDeps } from '../src/share-keys.js';
import { createAccount, unwrapIdentity } from '../src/crypto/account.js';
import { newShareKey, unwrapShareKey, wrapShareKey } from '../src/crypto/share.js';
import { basePath } from '../src/engine/rename.js';
import {
  inviteTo,
  preparationPlan,
  shareEnvelopeAad,
  shareFolder,
  leaveShare,
  requireEveryNameReadable,
  type AcceptDeps,
  type LeaveDeps,
  type SharedNode,
  type SharingDeps,
} from '../src/sharing.js';

const VAULT_SCOPE = 'vault-scope-id';
const SHARE_SCOPE = 'share-scope-id';

const node = (path: string, address: string | null = null): SharedNode => ({
  path,
  nodeId: `node:${path}`,
  address,
});

/** A trashed node as the server reports it: marked, named under `KV`, and on no listing of the client's. */
interface Trashed {
  nodeId: string;
  name: string;
  /** Its content, for a file; a folder has none. */
  sha256: string | null;
}

/**
 * What `GET /shares/:id/preparation` answers for a fresh share over `root`: every interior node
 * of the tree, named under `KV`, plus the trash the tree does not hold.
 */
const preparationRows = (
  vaultKey: Uint8Array,
  tree: readonly SharedNode[],
  opts: { history?: Record<string, string[]>; trash?: readonly Trashed[] } = {},
): PreparationEntry[] => {
  const row = (nodeId: string, name: string, sha256: string | null, deleted: boolean): PreparationEntry => {
    const { name_enc, name_key_id } = nameUnder(vaultKey, VAULT_SCOPE, name);
    return {
      node_id: nodeId,
      name_enc,
      name_key_id,
      type: sha256 ? 'file' : 'folder',
      deleted,
      sha256,
      needs_share_material: sha256 !== null,
      history_needing_material: opts.history?.[nodeId] ?? [],
    };
  };
  return [
    ...tree
      .filter((n) => n.path.startsWith('Team/'))
      .map((n) => row(n.nodeId, basePath(n.path), n.address, false)),
    ...(opts.trash ?? []).map((t) => row(t.nodeId, t.name, t.sha256, true)),
  ];
};

describe('what preparation must convert', () => {
  const vaultKey = newShareKey();
  const keyOf = (id: string | null) => {
    assert.equal(id, VAULT_SCOPE, 'a fresh share has every name under the vault key');
    return vaultKey;
  };
  const tree = [node('Team'), node('Team/notes'), node('Team/notes/a.md', 'addr-a'), node('Team/b.md', 'addr-b')];
  const local = new Map(tree.map((n) => [n.nodeId, n]));

  it('carries the name and the path separately, because both are needed', () => {
    // The name is what gets encrypted; the path is what gets read, since the dedup tag is
    // over the plaintext. The server has the first in ciphertext and the second not at all.
    const plan = preparationPlan(preparationRows(vaultKey, tree), keyOf, local);
    const item = plan.find((i) => i.nodeId === 'node:Team/notes/a.md');
    assert.equal(item!.name, 'a.md');
    assert.equal(item!.path, 'Team/notes/a.md');
    assert.equal(plan.length, 3, 'what the server lists, and the root is not in it (SH-01)');
  });

  it('marks folders as having no content to re-key', () => {
    const folder = preparationPlan(preparationRows(vaultKey, tree), keyOf, local).find(
      (i) => i.nodeId === 'node:Team/notes',
    );
    assert.equal(folder!.address, null);
  });

  it('includes the trash, which no listing of this device holds', () => {
    // The walk that found it: a subfolder deleted a minute before its parent was shared. Built
    // from the tree, the plan left it out, activation named it, and the share could never
    // leave `preparing`. Its content still needs an envelope; it is marked deleted so nothing
    // tries to read its plaintext for a tag.
    const rows = preparationRows(vaultKey, tree, {
      trash: [
        { nodeId: 'gone-folder', name: 'old', sha256: null },
        { nodeId: 'gone-file', name: 'draft.md', sha256: 'addr-gone' },
      ],
    });
    const plan = preparationPlan(rows, keyOf, local);

    const folder = plan.find((i) => i.nodeId === 'gone-folder');
    assert.equal(folder!.name, 'old', 'its name is read from the server, the only place it is');
    const file = plan.find((i) => i.nodeId === 'gone-file');
    assert.equal(file!.address, 'addr-gone', 'its bytes still need an envelope');
    assert.equal(file!.deleted, true, 'and no tag, because there is no plaintext on disk');
  });

  it('refuses a file whose copy here is not the one on the server', () => {
    // The tag is computed over what is on disk and the server cannot check it. Tagging other
    // bytes would leave the share's dedup index naming the wrong content.
    const stale = new Map(local).set('node:Team/b.md', node('Team/b.md', 'addr-older'));
    assert.throws(() => preparationPlan(preparationRows(vaultKey, tree), keyOf, stale), /Let a sync finish/);
  });

  it('skips the content of a file whose share material is already there', () => {
    // The server's answer, not a guess from the name's scope.
    const rows = preparationRows(vaultKey, tree).map((r) =>
      r.node_id === 'node:Team/b.md' ? { ...r, needs_share_material: false } : r,
    );
    const item = preparationPlan(rows, keyOf, local).find((i) => i.nodeId === 'node:Team/b.md');
    assert.equal(item!.address, null);
  });
});

/** A client that records what it was asked and answers with what the test dictates. */
const harness = (
  vaultKey: Uint8Array,
  contentKey: Uint8Array,
  opts: {
    /** The versions behind each head, which only the server can name. */
    history?: Record<string, string[]>;
    trash?: readonly Trashed[];
    /** A share of this account over a folder that stopped in `preparing`. */
    stopped?: { shareId: string; rootNodeId: string; shareKey: Uint8Array };
  } = {},
) => {
  const prepared: { shareId: string; items: unknown[] }[] = [];
  const created: Record<string, string>[] = [];
  let activated = 0;

  const deps: SharingDeps = {
    client: {
      createShare: async (body: Record<string, string>) => {
        created.push(body);
        return { share_id: 'share-1', state: 'preparing' };
      },
      prepareShare: async (shareId: string, items: unknown[]) => {
        prepared.push({ shareId, items });
      },
      // What the client cannot see for itself: the trash, and the versions behind each head.
      preparationOwed: async () =>
        preparationRows(vaultKey, [node('Team'), node('Team/a.md', 'addr-a')], {
          history: opts.history ?? {},
          trash: opts.trash ?? [],
        }),
      activateShare: async () => {
        activated++;
        return { state: 'active' };
      },
      // One envelope per blob, under the vault's own scope — what a file has before it is
      // shared, head and history alike.
      blobKeys: async (_vaultId: string, addresses: readonly string[]) =>
        new Map(
          addresses.map((a) => [a, [{ scopeId: VAULT_SCOPE, wrappedKey: wrapContentKey(vaultKey, contentKey) }]]),
        ),
      recipientPubkey: async () => ({ user_id: 'u1', pubkey: '' }),
      invite: async () => undefined,
      // Nothing half-built unless a test says so: a stopped share and the key it was built under.
      shares: async () => ({
        joined: opts.stopped
          ? [{ share_id: opts.stopped.shareId, vault_id: 'vault-1', is_initiator: true, state: 'preparing', root_node_id: opts.stopped.rootNodeId }]
          : [],
        invitations: [],
      }),
    } as unknown as SharingDeps['client'],
    scopes: {
      shareKey: (shareId: string) => {
        if (shareId !== opts.stopped?.shareId) throw new Error('this device holds no key for that share');
        return { keyId: SHARE_SCOPE, key: opts.stopped.shareKey };
      },
    },
    read: async () => utf8('the plaintext'),
    vaultId: 'vault-1',
    vaultKey,
    vaultScopeId: VAULT_SCOPE,
    newScopeId: () => SHARE_SCOPE,
  };

  return { deps, prepared, created, activated: () => activated };
};

describe('opening a share', () => {
  const vaultKey = newShareKey();
  const contentKey = newShareKey();
  const tree = [node('Team'), node('Team/a.md', 'addr-a')];

  it('wraps the share key so the initiator can find it again', async () => {
    // Their copy is a wrap rather than an envelope because it needs no delivery — it is
    // already on the device that made it. What it needs is to survive a restart without
    // asking the server for anything it could withhold.
    const h = harness(vaultKey, contentKey);
    const { shareKey } = await shareFolder(h.deps, 'Team', tree);

    const wrapped = h.created[0]!.wrapped_key_initiator!;
    assert.deepEqual(unwrapShareKey(vaultKey, wrapped), shareKey);
  });

  it('produces names a participant can actually read', async () => {
    // The point of the whole conversion, asserted the way a participant would experience
    // it: with `KS` and nothing else, the name comes back.
    const h = harness(vaultKey, contentKey);
    const { shareKey } = await shareFolder(h.deps, 'Team', tree);

    const items = h.prepared[0]!.items as { name_enc: string; name_hmac: string; name_key_id: string }[];
    assert.equal(items.length, 1, 'the root was not converted');
    assert.equal(decryptName(shareKey, items[0]!.name_enc), 'a.md');
    assert.equal(items[0]!.name_hmac, nameHmac(shareKey, 'a.md'), 'and the lookup hmac matches it');
    assert.equal(items[0]!.name_key_id, SHARE_SCOPE);
  });

  it('re-wraps the SAME content key rather than re-encrypting the file', async () => {
    // Preparation adds a second envelope for one blob; re-encrypting would double the
    // storage and change every address the tree already points at.
    const h = harness(vaultKey, contentKey);
    const { shareKey } = await shareFolder(h.deps, 'Team', tree);

    const items = h.prepared[0]!.items as { blob_envelopes: { wrapped_key: string; sha256: string }[] }[];
    const envelope = items[0]!.blob_envelopes[0]!;
    assert.equal(envelope.sha256, 'addr-a', 'the address is unchanged');
    assert.deepEqual(unwrapContentKey(shareKey, envelope.wrapped_key), contentKey, 'the same KC, a new wrap');
  });

  it('tags the content under the share scope, so dedup works between participants', async () => {
    const h = harness(vaultKey, contentKey);
    await shareFolder(h.deps, 'Team', tree);

    const items = h.prepared[0]!.items as { dedup_tags: { scope_id: string }[] }[];
    assert.equal(items[0]!.dedup_tags[0]!.scope_id, SHARE_SCOPE);
  });

  it('carries the versions behind a head, which its own tree does not hold', async () => {
    // A folder edited before it was shared. The client's tree knows `addr-a`; the two
    // revisions behind it exist only on the server, and activation refuses until each has an
    // envelope under KS. The tag stays with the head alone — a superseded version's
    // plaintext is not on disk to compute one over.
    const h = harness(vaultKey, contentKey, { history: { 'node:Team/a.md': ['addr-old-1', 'addr-old-2'] } });
    const { shareKey } = await shareFolder(h.deps, 'Team', tree);

    const items = h.prepared[0]!.items as {
      blob_envelopes: { sha256: string; wrapped_key: string }[];
      dedup_tags: { sha256: string }[];
    }[];
    assert.deepEqual(
      items[0]!.blob_envelopes.map((e) => e.sha256).sort(),
      ['addr-a', 'addr-old-1', 'addr-old-2'],
      'every blob the node points at travels, not only the head',
    );
    assert.deepEqual(
      unwrapContentKey(shareKey, items[0]!.blob_envelopes.find((e) => e.sha256 === 'addr-old-1')!.wrapped_key),
      contentKey,
      'and a superseded revision opens under KS afterwards',
    );
    assert.deepEqual(items[0]!.dedup_tags.map((t) => t.sha256), ['addr-a'], 'the tag belongs to the head alone');
  });

  it('prepares the trash too: a name under KS and an envelope, but no tag', async () => {
    const h = harness(vaultKey, contentKey, {
      trash: [
        { nodeId: 'gone-folder', name: 'old', sha256: null },
        { nodeId: 'gone-file', name: 'draft.md', sha256: 'addr-gone' },
      ],
    });
    let read = 0;
    h.deps.read = async (path) => {
      read++;
      assert.equal(path, 'Team/a.md', 'only the live file is read from disk');
      return utf8('the plaintext');
    };
    const { shareKey } = await shareFolder(h.deps, 'Team', tree);

    const items = h.prepared.flatMap((p) => p.items) as {
      node_id: string;
      name_enc: string;
      name_key_id: string;
      blob_envelopes?: { sha256: string; wrapped_key: string }[];
      dedup_tags?: unknown[];
    }[];
    const folder = items.find((i) => i.node_id === 'gone-folder');
    assert.equal(decryptName(shareKey, folder!.name_enc), 'old', 'a participant could read it after a restore');
    const file = items.find((i) => i.node_id === 'gone-file');
    assert.equal(file!.name_key_id, SHARE_SCOPE);
    assert.deepEqual(unwrapContentKey(shareKey, file!.blob_envelopes![0]!.wrapped_key), contentKey);
    assert.equal(file!.dedup_tags, undefined, 'no tag: its plaintext is not on disk');
    assert.equal(read, 1);
  });

  it('finishes a share of the same folder that stopped in preparing, under the key it began with', async () => {
    // The incident: a share left in `preparing` marks the folder, so a second share over it is
    // refused — and once a batch has landed it cannot be cancelled either. Sharing the folder
    // again is the button a person has, so it resumes rather than starting over.
    const before = newShareKey();
    const h = harness(vaultKey, contentKey, {
      stopped: { shareId: 'share-stopped', rootNodeId: 'node:Team', shareKey: before },
    });
    const out = await shareFolder(h.deps, 'Team', tree);

    assert.equal(h.created.length, 0, 'no second share is opened over the folder');
    assert.equal(out.shareId, 'share-stopped');
    assert.deepEqual(out.shareKey, before, 'the key the first attempt wrapped, so nothing it prepared is lost');
    const items = h.prepared[0]!.items as { name_enc: string }[];
    assert.equal(decryptName(before, items[0]!.name_enc), 'a.md');
    assert.equal(h.activated(), 1);
  });

  it('opens a new share when the unfinished one is over a different folder', async () => {
    const h = harness(vaultKey, contentKey, {
      stopped: { shareId: 'share-elsewhere', rootNodeId: 'node:Other', shareKey: newShareKey() },
    });
    const out = await shareFolder(h.deps, 'Team', tree);
    assert.equal(h.created.length, 1);
    assert.equal(out.shareId, 'share-1');
  });

  it('activates only after everything is prepared', async () => {
    // Order matters: a share that cannot be activated is still `preparing`, and the
    // initiator can cancel it having lost nothing. Nobody has been asked to join yet.
    const h = harness(vaultKey, contentKey);
    await shareFolder(h.deps, 'Team', tree);

    assert.equal(h.prepared.length, 1);
    assert.equal(h.activated(), 1);
  });

  it('refuses a folder the server has never seen', async () => {
    const h = harness(vaultKey, contentKey);
    await assert.rejects(() => shareFolder(h.deps, 'Nowhere', tree), /not on the server/);
  });
});

describe('handing the key to somebody else', () => {
  /** Seal a share key to a fresh recipient and hand back what was sent. */
  const sealFor = async (recipientPublic: Uint8Array, shareKey: Uint8Array, userId = 'u1') => {
    let sent = '';
    await inviteTo(
      {
        client: {
          recipientPubkey: async () => ({ user_id: userId, pubkey: toBase64(recipientPublic) }),
          invite: async (_id: string, body: { wrapped_key: string }) => {
            sent = body.wrapped_key;
          },
        } as unknown as SharingDeps['client'],
      },
      'share-1',
      'someone',
      shareKey,
    );
    const envelope = fromBase64(sent);
    return { enc: envelope.subarray(0, 32), ciphertext: envelope.subarray(32) };
  };

  it('seals it so only their private key opens it', async () => {
    const recipient = newKeypair();
    const shareKey = newShareKey();
    const sealed = await sealFor(recipient.publicKey, shareKey);

    const opened = openFrom(recipient.secretKey, sealed, new Uint8Array(0), shareEnvelopeAad('share-1', 'u1'));
    assert.deepEqual(opened, shareKey, 'the recipient recovers exactly the share key');
  });

  it('binds the envelope to THIS share, so it cannot be replayed under another', async () => {
    // docs/06: aad = format_version ‖ share_id ‖ recipient_user_id. Without it the AEAD
    // proves only that somebody held the recipient's public key, not what they meant by it.
    const recipient = newKeypair();
    const sealed = await sealFor(recipient.publicKey, newShareKey());

    assert.throws(() =>
      openFrom(recipient.secretKey, sealed, new Uint8Array(0), shareEnvelopeAad('another-share', 'u1')),
    );
  });

  it('binds it to THIS recipient, so it cannot be handed to a different participant', async () => {
    const recipient = newKeypair();
    const sealed = await sealFor(recipient.publicKey, newShareKey());

    assert.throws(() =>
      openFrom(recipient.secretKey, sealed, new Uint8Array(0), shareEnvelopeAad('share-1', 'somebody-else')),
    );
  });
});

describe('the share key itself', () => {
  it('survives a wrap and an unwrap under the vault key', () => {
    const kv = newShareKey();
    const ks = newShareKey();
    assert.deepEqual(unwrapShareKey(kv, wrapShareKey(kv, ks)), ks);
  });

  it('is not derived from anything, so two are never the same', () => {
    // It has to be readable by people who will never hold this account's seed, which is
    // exactly why it cannot be a branch of it.
    assert.notDeepEqual(newShareKey(), newShareKey());
  });

  it('refuses to open under the wrong key rather than returning rubbish', () => {
    const ks = newShareKey();
    assert.throws(() => unwrapShareKey(newShareKey(), wrapShareKey(newShareKey(), ks)));
  });
});

describe('the account identity, which is how a share reaches somebody', () => {
  it('round-trips the private half through the seed', async () => {
    // Every device of the account recovers the SAME identity, because it identifies the
    // account rather than the device — which is why a paired device is handed enc_privkey
    // instead of making a pair of its own.
    const { createAccount, unwrapIdentity } = await import('../src/crypto/account.js');
    const account = createAccount('a passphrase', { v: 19, m: 65536, t: 3, p: 1 });

    const secret = unwrapIdentity(account.seed, account.encPrivkey);
    const { newKeypair: _k } = await import('../src/crypto/hpke.js');
    const sealed = await (async () => {
      const shareKey = newShareKey();
      const { sealTo } = await import('../src/crypto/hpke.js');
      return { shareKey, env: sealTo(fromBase64(account.pubkey), new Uint8Array(0), new Uint8Array(0), shareKey) };
    })();

    assert.deepEqual(
      openFrom(secret, sealed.env, new Uint8Array(0), new Uint8Array(0)),
      sealed.shareKey,
      'the published pubkey and the wrapped privkey are two halves of one pair',
    );
  });

  it('is generated, not derived, so two accounts from one passphrase still differ', async () => {
    // docs/06 says generated. A derived identity could not be replaced without replacing
    // the seed, and this asserts the model rather than the convenience.
    const { createAccount } = await import('../src/crypto/account.js');
    const a = createAccount('same passphrase', { v: 19, m: 65536, t: 3, p: 1 });
    const b = createAccount('same passphrase', { v: 19, m: 65536, t: 3, p: 1 });

    assert.notEqual(a.pubkey, b.pubkey);
  });

  it('will not give up the private half under the wrong seed', async () => {
    const { createAccount, unwrapIdentity, newSeed } = await import('../src/crypto/account.js');
    const account = createAccount('a passphrase', { v: 19, m: 65536, t: 3, p: 1 });

    assert.throws(() => unwrapIdentity(newSeed(), account.encPrivkey));
  });
});

describe('making the wrapped keys usable', () => {
  const setup = () => ({
    account: createAccount('a passphrase', { v: 19, m: 65536, t: 3, p: 1 }),
    vaultKey: newShareKey(),
    userId: 'user-1',
  });

  it('opens the initiator’s own copy with the vault key', async () => {
    const { shareKeysFrom } = await import('../src/share-keys.js');
    const { account, vaultKey, userId } = setup();
    const ks = newShareKey();

    const { keys, unopenable } = shareKeysFrom(
      [
        { scope: 'vault', key_id: 'vault-scope' },
        {
          scope: 'share',
          key_id: SHARE_SCOPE,
          share_id: 'share-1',
          wrapped_key: wrapShareKey(vaultKey, ks),
          wrapping: 'vault',
        },
      ],
      { vaultKey, openIdentity: () => unwrapIdentity(account.seed, account.encPrivkey), userId },
    );

    assert.deepEqual(keys.get(SHARE_SCOPE), ks);
    assert.deepEqual(unopenable, []);
  });

  it('opens a participant’s copy with the account identity instead', async () => {
    const { shareKeysFrom } = await import('../src/share-keys.js');
    const { sealTo } = await import('../src/crypto/hpke.js');
    const { account, vaultKey, userId } = setup();
    const ks = newShareKey();

    const sealed = sealTo(
      fromBase64(account.pubkey),
      new Uint8Array(0),
      shareEnvelopeAad('share-1', userId),
      ks,
    );
    const { keys } = shareKeysFrom(
      [
        {
          scope: 'share',
          key_id: SHARE_SCOPE,
          share_id: 'share-1',
          wrapped_key: toBase64(concatBytes(sealed.enc, sealed.ciphertext)),
          wrapping: 'account',
        },
      ],
      { vaultKey, openIdentity: () => unwrapIdentity(account.seed, account.encPrivkey), userId },
    );

    assert.deepEqual(keys.get(SHARE_SCOPE), ks, 'the same key the initiator holds');
  });

  it('drops a scope it cannot open rather than failing the whole vault', async () => {
    // One unreadable share must not stop a vault from syncing. The engine still refuses
    // loudly at the one place it matters — meeting a name under a key it does not hold.
    const { shareKeysFrom } = await import('../src/share-keys.js');
    const { account, vaultKey, userId } = setup();

    const { keys, unopenable } = shareKeysFrom(
      [
        {
          scope: 'share',
          key_id: 'good',
          share_id: 's1',
          wrapped_key: wrapShareKey(vaultKey, newShareKey()),
          wrapping: 'vault',
        },
        { scope: 'share', key_id: 'bad', share_id: 's2', wrapped_key: 'AAAA', wrapping: 'vault' },
      ],
      { vaultKey, openIdentity: () => unwrapIdentity(account.seed, account.encPrivkey), userId },
    );

    assert.ok(keys.has('good'), 'the readable one still arrives');
    assert.deepEqual(unopenable, ['bad'], 'and the other is reported, not swallowed');
  });

  it('ignores the vault’s own scope, which is not a share key', async () => {
    const { shareKeysFrom } = await import('../src/share-keys.js');
    const { account, vaultKey, userId } = setup();
    const { keys } = shareKeysFrom([{ scope: 'vault', key_id: 'vault-scope' }], {
      vaultKey,
      openIdentity: () => unwrapIdentity(account.seed, account.encPrivkey),
      userId,
    });
    assert.equal(keys.size, 0);
  });
});

describe('finding which scope is whose', () => {
  /** One opening of a vault that reports these scopes — all a share-key lookup reads of it. */
  const scopesOf = (scopes: Scope[], deps: ShareKeyDeps) =>
    VaultScopes.open({ root_node_id: 'root', scopes } as unknown as OpenedVault, deps);

  const setup = () => ({
    account: createAccount('a passphrase', { v: 19, m: 65536, t: 3, p: 1 }),
    vaultKey: newShareKey(),
    userId: 'user-1',
  });

  it('answers the key and its scope id together, from one lookup', async () => {
    // They were two `find` expressions a line apart, and every caller needed both: the key
    // opens the names, the id says which names it opens.
    const { account, vaultKey, userId } = setup();
    const ks = newShareKey();

    const found = scopesOf(
      [
        { scope: 'vault', key_id: 'vault-scope' },
        { scope: 'share', key_id: 'other', share_id: 'share-2', wrapped_key: wrapShareKey(vaultKey, newShareKey()), wrapping: 'vault' },
        { scope: 'share', key_id: SHARE_SCOPE, share_id: 'share-1', wrapped_key: wrapShareKey(vaultKey, ks), wrapping: 'vault' },
      ],
      { vaultKey, openIdentity: () => unwrapIdentity(account.seed, account.encPrivkey), userId },
    ).shareKey('share-1');

    assert.equal(found.keyId, SHARE_SCOPE, 'the scope of the share that was asked for');
    assert.deepEqual(found.key, ks, 'and the key of the same one');
  });

  it('refuses loudly for a share this device holds no key for', async () => {
    // The opposite of `shareKeysFrom`, deliberately: that one is asked about every scope a
    // vault reports and must not fail a sync over one bad envelope. This is asked about a
    // share somebody just pressed a button on, where silence means failing later, elsewhere.
    const { account, vaultKey, userId } = setup();
    const deps = { vaultKey, openIdentity: () => unwrapIdentity(account.seed, account.encPrivkey), userId };

    assert.throws(
      () => scopesOf([{ scope: 'vault', key_id: 'vault-scope' }], deps).shareKey('share-1'),
      /holds no key for that share/,
    );
    assert.throws(
      () =>
        scopesOf(
          [
            { scope: 'vault', key_id: 'vault-scope' },
            { scope: 'share', key_id: SHARE_SCOPE, share_id: 'share-1', wrapped_key: 'AAAA', wrapping: 'vault' },
          ],
          deps,
        ).shareKey('share-1'),
      /cannot open the key for that share/,
      'holding the envelope and being unable to open it is a different sentence',
    );
  });

  it('names the vault’s own scope, and says so when there is none', async () => {
    const { vaultScopeIdOf } = await import('../src/share-keys.js');
    assert.equal(
      vaultScopeIdOf([
        { scope: 'share', key_id: SHARE_SCOPE, share_id: 'share-1', wrapped_key: 'x', wrapping: 'vault' },
        { scope: 'vault', key_id: 'vault-scope' },
      ]),
      'vault-scope',
    );
    // A vault always has one, so its absence is a broken answer rather than a case to handle.
    assert.throws(() => vaultScopeIdOf([]), /no key scope of its own/);
  });
});

describe('placing a replica in a vault that knows nothing about it', () => {
  it('keeps the wanted name when it is free', async () => {
    const { freeName } = await import('../src/sharing.js');
    assert.equal(freeName('Notes', new Set(['Other'])), 'Notes');
  });

  it('steps aside when something is already called that', async () => {
    // Two people can easily both have a folder called "Notes"; refusing the join over it
    // would be a poor trade for the person accepting.
    const { freeName } = await import('../src/sharing.js');
    assert.equal(freeName('Notes', new Set(['Notes'])), 'Notes 2');
    assert.equal(freeName('Notes', new Set(['Notes', 'Notes 2'])), 'Notes 3');
  });

  it('names the replica root under the joiner’s OWN key, not the share’s', async () => {
    // The interior stays under KS; the root lands among their private folders, so it is
    // theirs to read and theirs to call anything.
    const { acceptInvitation } = await import('../src/sharing.js');
    const vaultKey = newShareKey();
    let sent: Record<string, string> = {};

    await acceptInvitation(
      {
        client: {
          joinShare: async (_id: string, body: Record<string, string>) => {
            sent = body;
            return { root_node_id: 'new-root' };
          },
        } as unknown as AcceptDeps['client'],
        vaultId: 'vault-1',
        vaultKey,
        vaultScopeId: 'vault-scope',
      },
      'share-1',
      'parent-node',
      'Shared notes',
    );

    assert.equal(sent.name_key_id, 'vault-scope');
    assert.equal(decryptName(vaultKey, sent.name_enc!), 'Shared notes');
    assert.equal(sent.vault_id, 'vault-1', 'the vault is the one this client runs in (AC-Q4)');
  });
});

describe('leaving, which is the conversion run backwards', () => {
  /** Records what leaving sent, answering with an envelope under the share scope. */
  const leaving = (vaultKey = newShareKey(), shareKey = newShareKey(), contentKey = newShareKey()) => {
    const sent: { nodes: FinalizeNode[] }[] = [];
    let began = 0;
    const deps: LeaveDeps = {
      client: {
        leaveShare: async () => {
          began++;
          return { ended: false };
        },
        finalizeLeave: async (_id: string, nodes: FinalizeNode[]) => {
          sent.push({ nodes });
        },
        blobKeys: async () =>
          new Map([['addr-a', [{ scopeId: SHARE_SCOPE, wrappedKey: wrapContentKey(shareKey, contentKey) }]]]),
      } as unknown as LeaveDeps['client'],
      read: async () => utf8('the plaintext'),
      vaultId: 'vault-1',
      vaultKey,
      vaultScopeId: 'vault-scope',
    };
    // The harness owns the share key, so a test cannot accidentally leave with a different
    // one than the envelopes were wrapped under.
    return { deps, sent, shareKey, vaultKey, contentKey, began: () => began };
  };

  const replica = [
    { nodeId: 'n-root', path: 'Shared', name: 'Shared', address: null },
    { nodeId: 'n-a', path: 'Shared/a.md', name: 'a.md', address: 'addr-a' },
  ];

  it('stops propagation before converting anything', async () => {
    // The order is the whole safety of it: a device that dies in between has stopped
    // receiving and has not yet left, which is exactly where a revoked offline device sits.
    const h = leaving();
    await leaveShare(h.deps, 'share-1', h.shareKey, SHARE_SCOPE, replica);

    assert.equal(h.began(), 1);
    assert.equal(h.sent.length, 1, 'and the conversion followed it');
  });

  it('returns the names to the vault key, so the folder still opens afterwards', async () => {
    const h = leaving();
    await leaveShare(h.deps, 'share-1', h.shareKey, SHARE_SCOPE, replica);

    const node = h.sent[0]!.nodes.find((n) => n.node_id === 'n-a')!;
    assert.equal(node.name_key_id, 'vault-scope');
    assert.equal(decryptName(h.vaultKey, node.name_enc), 'a.md', 'readable with KV alone');
  });

  it('re-wraps the same content key rather than re-encrypting the file', async () => {
    // Leaving keeps the copy (SH-05); the bytes never move. Only who can name and unwrap
    // them changes.
    const h = leaving();
    await leaveShare(h.deps, 'share-1', h.shareKey, SHARE_SCOPE, replica);

    const node = h.sent[0]!.nodes.find((n) => n.node_id === 'n-a')!;
    const envelope = node.vault_envelopes![0]!;
    assert.equal(envelope.sha256, 'addr-a', 'the same address');
    assert.deepEqual(unwrapContentKey(h.vaultKey, envelope.wrapped_key), h.contentKey, 'the same KC');
  });

  it('sends the whole replica in one pass, root included', async () => {
    // Finalization is checked for completeness, unlike preparation's resumable batches: a
    // half-converted replica is a folder its owner can no longer open.
    const h = leaving();
    await leaveShare(h.deps, 'share-1', h.shareKey, SHARE_SCOPE, replica);

    assert.equal(h.sent.length, 1, 'one request, not batches');
    assert.deepEqual(
      h.sent[0]!.nodes.map((n) => n.node_id).sort(),
      ['n-a', 'n-root'],
      'every live node, including the root that needed no work',
    );
  });

  it('reports when the departure ended the share for everybody', async () => {
    const h = leaving();
    (h.deps.client as unknown as { leaveShare: () => Promise<{ ended: boolean }> }).leaveShare = async () => ({
      ended: true,
    });

    const out = await leaveShare(h.deps, 'share-1', h.shareKey, SHARE_SCOPE, replica);
    assert.equal(out.ended, true, 'the client has to say "the share is over" rather than "you left"');
  });

  it('refuses when PREPARING meets a file with no key under the vault scope', async () => {
    // The mirror of the rule leaving needs. Building a share around a file nobody can open
    // is worth stopping for; walking away from one is not.
    const h = harness(newShareKey(), newShareKey());
    (h.deps.client as unknown as { blobKeys: () => Promise<Map<string, never[]>> }).blobKeys = async () => new Map();

    await assert.rejects(
      () => shareFolder(h.deps, 'Team', [node('Team'), node('Team/a.md', 'addr-a')]),
      /no content key under scope/,
    );
  });
});

describe('what a departure demands before it starts', () => {
  /** A device holding the vault key and this share's key, and nothing else. */
  const holding = (openable: readonly string[]) => ({
    keyIfOpenable: (id: string | null | undefined) =>
      !id || openable.includes(id) ? new Uint8Array(32) : undefined,
  });

  it('starts when every name in the replica can be read', () => {
    const rows = [
      { name_enc: 'aaaa', name_key_id: null },
      { name_enc: 'bbbb', name_key_id: SHARE_SCOPE },
    ];
    assert.doesNotThrow(() => requireEveryNameReadable(rows, holding([SHARE_SCOPE])));
  });

  it('refuses before anything is touched, and says how many and which scope', () => {
    // The refusal is the whole point: finalization is checked for COMPLETENESS, and the
    // schema will not unmark a node whose name is not yet under KV, so a name this device
    // cannot read is not a node to skip — it is a departure that cannot be completed. Saying
    // so up front is the difference between "nothing happened" and a share left mid-conversion.
    const rows = [
      { name_enc: 'aaaa', name_key_id: null },
      { name_enc: 'bbbb', name_key_id: 'a-scope-that-never-arrived' },
      { name_enc: 'cccc', name_key_id: 'a-scope-that-never-arrived' },
    ];

    assert.throws(
      () => requireEveryNameReadable(rows, holding([SHARE_SCOPE])),
      (e: Error) => {
        assert.match(e.message, /cannot read 2 name/, 'counted, not just noticed');
        assert.match(e.message, /a-scope-that-never-arrived/, 'and named');
        assert.match(e.message, /Nothing has been changed/, 'and says the share is intact');
        return true;
      },
    );
  });

  it('refuses a node with no name at all, rather than inventing one', () => {
    // This is where the node id used to be substituted. `rekey` re-encrypts a name
    // unconditionally, so carrying on here renamed somebody's file to a UUID under their own
    // vault key — a wrong name rather than a missing one, and nothing downstream could tell.
    const rows = [{ name_enc: null, name_key_id: SHARE_SCOPE }];
    assert.throws(() => requireEveryNameReadable(rows, holding([SHARE_SCOPE])), /cannot read 1 name/);
  });
});

describe('a departure that meets damaged material', () => {
  it('still finishes when a file has no key under the share scope', async () => {
    // Seen on a live vault: files edited while an earlier defect wrote their content
    // envelope under the vault key while their NAME was under the share key. There is
    // nothing to convert, and refusing over it stranded the whole vault — the names stay
    // under a key that is about to be withdrawn.
    const vaultKey = newShareKey();
    const shareKey = newShareKey();
    const sent: { nodes: FinalizeNode[] }[] = [];
    const deps: LeaveDeps = {
      client: {
        leaveShare: async () => ({ ended: false }),
        finalizeLeave: async (_id: string, nodes: FinalizeNode[]) => {
          sent.push({ nodes });
        },
        // No envelope under the share scope — only the vault's, which is the damage.
        blobKeys: async () => new Map([['addr-a', [{ scopeId: 'vault-scope', wrappedKey: 'x' }]]]),
      } as unknown as LeaveDeps['client'],
      read: async () => utf8('the plaintext'),
      vaultId: 'vault-1',
      vaultKey,
      vaultScopeId: 'vault-scope',
    };

    await leaveShare(deps, 'share-1', shareKey, SHARE_SCOPE, [
      { nodeId: 'n-a', path: 'Shared/a.md', name: 'a.md', address: 'addr-a' },
    ]);

    const node = sent[0]!.nodes[0]!;
    assert.equal(decryptName(vaultKey, node.name_enc), 'a.md', 'the name still comes back to KV');
    assert.equal(node.vault_envelopes, undefined, 'and nothing is invented for the content');
  });
});
