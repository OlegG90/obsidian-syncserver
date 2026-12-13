/**
 * A server restored from a backup, when this device cannot put everything back in one pass.
 *
 * The epoch is announced once: the pass that meets it saves a new cursor, and the next one is ordinary.
 * So whatever the first could not finish has to survive as this device's own work, or the next pass reads
 * the backup's older text as news and takes it.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { CursorRejected } from '../src/api/client.js';
import { sha256 } from '@noble/hashes/sha2.js';

import { vaultKey } from '../src/crypto/account.js';
import { randomBytes, toHex, utf8 } from '../src/crypto/bytes.js';
import { SyncEngine } from '../src/engine/engine.js';
import { FakeVault } from './fake-vault.js';
import { NotesServer } from './notes-server.js';
import { openedWith, Store, type VaultConstants } from './one-file-wire.js';
import { scopesOf } from './vault-scopes.js';

const vaultId = '11111111-1111-4111-8111-111111111111';
const V: VaultConstants = { vaultId, rootNodeId: 'root', scopeId: 'scope-vault', kv: vaultKey(randomBytes(32), vaultId) };

const restored: CursorRejected = { rejected: true, reason: 'restore' };

/** Long enough to be recognised as the same file under another name (`RENAME_MIN_BYTES`). */
const NEWER = `what this device synced after the backup ${'.'.repeat(600)}`;
const OLDER = 'what the backup holds';

/**
 * `note.md` was in step here as `NEWER`; then the server went back to a backup where it is `backup`, or —
 * with `null` — where it does not exist yet.
 */
const afterRestore = (backup: { path?: string } | null = {}, local = { path: 'note.md', text: NEWER }) => {
  const server = new NotesServer(V);
  const vault = new FakeVault();
  const address = server.put('node-note', 'note.md', NEWER);
  const { rev } = server.nodes.get('node-note')!;
  const store = new Store({
    cursor: 'cursor',
    nodes: { 'note.md': { nodeId: 'node-note', rev, plainHash: toHex(sha256(utf8(NEWER))), address } },
  });
  if (backup) server.put('node-note', backup.path ?? 'note.md', OLDER);
  else server.nodes.delete('node-note');
  vault.seed(local.path, local.text);

  const engine = new SyncEngine(server, vaultId, scopesOf(openedWith(V), V.kv), vault, store);
  /** The pass that hears of the restore, then the epoch is over. */
  const firstPass = async () => {
    const announced = server.probe;
    server.probe = restored;
    const report = await engine.sync();
    server.probe = announced;
    return report;
  };
  const here = (): Record<string, string> => Object.fromEntries(vault.paths().map((p) => [p, vault.contents(p)!]));
  return { server, synced: address, vault, store, engine, firstPass, here };
};

describe('what a pass after a restore could not send', () => {
  it('is sent by the next one, not replaced by the backup’s text', async () => {
    const { server, engine, firstPass, here } = afterRestore();
    server.refuseOnce.add('node-note');

    assert.equal((await firstPass()).errors.length, 1);
    const second = await engine.sync();

    assert.deepEqual([second.errors, second.conflicts, second.pulled], [[], [], []]);
    assert.deepEqual(here(), { 'note.md': NEWER });
    assert.deepEqual(server.notes(), here());
  });

  it('is read again after an edit made in between, and both are sent as one', async () => {
    const { server, vault, engine, firstPass, here } = afterRestore();
    server.refuseOnce.add('node-note');

    await firstPass();
    vault.seed('note.md', 'edited since');
    await engine.sync();

    assert.deepEqual(here(), { 'note.md': 'edited since' });
    assert.deepEqual(server.notes(), here());
  });

  it('meets an edit made elsewhere in between as a conflict, not over it', async () => {
    const { server, engine, firstPass, here } = afterRestore();
    server.refuseOnce.add('node-note');

    await firstPass();
    server.put('node-note', 'note.md', 'written elsewhere since');
    const second = await engine.sync();

    assert.equal(second.conflicts.length, 1);
    assert.deepEqual(here(), { 'note.md': 'written elsewhere since', [second.conflicts[0]!.conflictPath]: NEWER });
    assert.deepEqual(server.notes(), here());
  });

  it('survives when the backup does not have the note at all', async () => {
    const { server, engine, firstPass, here } = afterRestore(null);
    server.refuseOnce.add('note.md');

    assert.equal((await firstPass()).errors.length, 1);
    const second = await engine.sync();

    assert.deepEqual([second.errors, second.removed], [[], []]);
    assert.deepEqual(here(), { 'note.md': NEWER });
    assert.deepEqual(server.notes(), here());
  });

  it('survives when the backup has the note under another name', async () => {
    const { server, engine, firstPass, here } = afterRestore({ path: 'earlier name.md' });
    server.refuseOnce.add('node-note');

    assert.equal((await firstPass()).errors.length, 1);
    await engine.sync();

    assert.deepEqual(here(), { 'earlier name.md': NEWER });
    assert.deepEqual(server.notes(), here());
  });
});

describe('a note renamed here before the restore was heard of', () => {
  it('is moved and keeps its text, then and at the next pass', async () => {
    const { server, engine, firstPass, here } = afterRestore({}, { path: 'renamed.md', text: NEWER });

    const first = await firstPass();
    assert.deepEqual(first.errors, []);
    assert.deepEqual(first.renamed, [{ from: 'note.md', to: 'renamed.md' }]);
    await engine.sync();

    assert.deepEqual(here(), { 'renamed.md': NEWER });
    assert.deepEqual(server.notes(), here());
  });

  it('is still the same note when the move is refused', async () => {
    const { server, engine, firstPass, here } = afterRestore({}, { path: 'renamed.md', text: NEWER });
    server.refuseOnce.add('node-note');

    assert.equal((await firstPass()).errors.length, 1);
    const second = await engine.sync();

    assert.deepEqual([second.errors, second.renamed], [[], [{ from: 'note.md', to: 'renamed.md' }]]);
    assert.deepEqual(here(), { 'renamed.md': NEWER });
    assert.equal(server.nodes.get('node-note')!.path, 'renamed.md', 'moved with its history, not made again');
    assert.deepEqual(server.notes(), here());
  });
});

describe('what the pass that heard of the restore could not reach', () => {
  it('is in a folder whose move was refused, and in no backup', async () => {
    const { server, vault, store, engine, firstPass, here } = afterRestore(null, { path: 'New/note.md', text: NEWER });
    server.folder('node-folder', 'Old');
    const address = server.put('node-other', 'Old/other.md', OLDER);
    store.state.nodes = {
      'Old/note.md': store.state.nodes['note.md']!,
      'Old/other.md': { nodeId: 'node-other', rev: 1, plainHash: toHex(sha256(utf8(OLDER))), address },
    };
    vault.seed('New/other.md', OLDER);
    server.refuseOnce.add('node-folder');

    assert.equal((await firstPass()).errors.length, 1);
    const second = await engine.sync();

    assert.deepEqual([second.errors, second.removed], [[], []]);
    assert.deepEqual(here(), { 'New/note.md': NEWER, 'New/other.md': OLDER });
    assert.deepEqual(server.notes(), here());
  });

  it('is under a folder deleted there, and is sent once that folder is back', async () => {
    const { server, engine, firstPass, here } = afterRestore();
    const node = server.nodes.get('node-note')!;
    node.orphaned = true;

    await firstPass();
    assert.deepEqual(here(), { 'note.md': NEWER });
    node.orphaned = false;
    const second = await engine.sync();

    assert.deepEqual([second.errors, second.conflicts], [[], []]);
    assert.deepEqual(here(), { 'note.md': NEWER });
    assert.deepEqual(server.notes(), here());
  });

  // Out of reach is not gone: the listing has it, with the very content this device synchronised.
  it('owes nothing when the server has it unchanged: later news about it is ordinary news', async () => {
    for (const later of ['edited', 'deleted']) {
      const { server, synced, engine, firstPass, here } = afterRestore();
      const node = server.nodes.get('node-note')!;
      Object.assign(node, { address: synced, orphaned: true });

      await firstPass();
      node.orphaned = false;
      if (later === 'edited') server.put('node-note', 'note.md', 'written elsewhere');
      else server.nodes.delete('node-note');
      const second = await engine.sync();

      assert.deepEqual([second.errors, second.conflicts], [[], []], later);
      assert.deepEqual(here(), later === 'edited' ? { 'note.md': 'written elsewhere' } : {});
      assert.deepEqual(server.notes(), here(), later);
    }
  });

  it('is marked no longer once it has been sent: a later edit elsewhere simply arrives', async () => {
    const { server, engine, firstPass, here } = afterRestore();

    await firstPass();
    await engine.sync();
    server.put('node-note', 'note.md', 'written elsewhere');
    const report = await engine.sync();

    assert.deepEqual([report.errors, report.conflicts], [[], []]);
    assert.deepEqual(here(), { 'note.md': 'written elsewhere' });
  });
});
