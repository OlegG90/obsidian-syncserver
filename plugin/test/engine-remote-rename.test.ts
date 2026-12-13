/**
 * A node renamed on the server, when the rest of the story does not go to plan.
 *
 * Following the rename is two facts, not one: the file has a new path, and the file has — or has not
 * yet — been brought into step at it. The state may claim the second only once it is true, because the
 * next pass believes it. So where the first pass fails or is overtaken there is a second one, and it must
 * still see what the first left undone.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Change, Delta, Material } from '@syncserver/shared';
import { sha256 } from '@noble/hashes/sha2.js';

import type { CursorRejected } from '../src/api/client.js';
import { vaultKey } from '../src/crypto/account.js';
import { openBlob, sealBlob } from '../src/crypto/blob.js';
import { fromUtf8, randomBytes, toHex, utf8 } from '../src/crypto/bytes.js';
import { unwrapContentKey } from '../src/crypto/scope.js';
import { SyncEngine } from '../src/engine/engine.js';
import type { VaultWire } from '../src/engine/wire.js';
import { CountingVault } from './fake-vault.js';
import { openedWith, Store, type VaultConstants } from './one-file-wire.js';
import { scopesOf } from './vault-scopes.js';
import { envelopesFor, rootRow, row } from './wire-shapes.js';

const vaultId = '11111111-1111-4111-8111-111111111111';
const V: VaultConstants = { vaultId, rootNodeId: 'root', scopeId: 'scope-vault', kv: vaultKey(randomBytes(32), vaultId) };
const nodeId = 'node-note';

/**
 * A server holding one note, which keeps what it is given and honours the content precondition.
 *
 * `OneFileWire` accepts every PUT and forgets it, which is enough for one pass. These need the second
 * pass to meet what the first one did — and what another device did in between — so this one remembers.
 */
class NoteServer implements VaultWire {
  private readonly blobs = new Map<string, { bytes: Uint8Array; contentKey?: Uint8Array }>();
  private address: string;
  private rev = 2;
  private created = 0;
  /** Refuse the next call of this kind, then recover — a backup under way, or no network. */
  refuseOnce: 'putContent' | 'putBlob' | 'getBlob' | undefined;
  /** `has_more`, so the probe is never quiet and every pass walks the tree as it is by then. */
  probe: Delta | CursorRejected = { changes: [], events: [], next_cursor: 'cursor', has_more: true };

  constructor(public path: string, text: string) {
    this.address = this.store(text);
  }

  private store(text: string): string {
    const s = sealBlob(utf8(text));
    this.blobs.set(s.sha256, { bytes: s.bytes, contentKey: s.contentKey });
    return s.sha256;
  }

  private maybeRefuse(call: string): void {
    if (this.refuseOnce !== call) return;
    this.refuseOnce = undefined;
    throw new Error('503 backup_in_progress');
  }

  get currentAddress(): string {
    return this.address;
  }

  text(): string {
    const b = this.blobs.get(this.address)!;
    return fromUtf8(openBlob(b.contentKey!, b.bytes));
  }

  /** Another device writes the note. */
  edit(text: string): void {
    this.address = this.store(text);
    this.rev++;
  }

  rename(path: string): void {
    this.path = path;
    this.rev++;
  }

  async listNodes(): Promise<{ nodes: Change[]; snapshot: string }> {
    const size = this.blobs.get(this.address)!.bytes.length;
    return {
      snapshot: 'cursor',
      nodes: [
        rootRow(V.rootNodeId),
        row({ nodeId, parentId: V.rootNodeId, name: this.path, key: V.kv, scopeId: V.scopeId, rev: this.rev, content: { sha256: this.address, size } }),
      ],
    };
  }

  async delta(): Promise<Delta | CursorRejected> {
    return this.probe;
  }

  async dedupLookup(): Promise<Map<string, string>> {
    return new Map();
  }

  async putBlob(sealed: { sha256: string; bytes: Uint8Array }): Promise<{ sha256: string; size: number }> {
    this.maybeRefuse('putBlob');
    this.blobs.set(sealed.sha256, { bytes: sealed.bytes });
    return { sha256: sealed.sha256, size: sealed.bytes.length };
  }

  async getBlob(address: string): Promise<Uint8Array | undefined> {
    this.maybeRefuse('getBlob');
    return this.blobs.get(address)?.bytes;
  }

  async blobKeys(_v: string, addresses: string[]) {
    const offers = [...this.blobs].flatMap(([address, b]) =>
      b.contentKey ? [{ sha256: address, contentKey: b.contentKey, scopeId: V.scopeId, key: V.kv }] : []);
    return envelopesFor(offers, addresses);
  }

  async putContent(_v: string, _n: string, body: { sha256: string; base_sha256: string | null } & Material) {
    this.maybeRefuse('putContent');
    if (body.base_sha256 !== this.address) return { conflict: 'base_mismatch' as const, sha256: this.address, rev: this.rev };
    for (const e of body.blob_envelopes ?? []) this.blobs.get(e.sha256)!.contentKey = unwrapContentKey(V.kv, e.wrapped_key);
    this.address = body.sha256;
    return { rev: ++this.rev };
  }

  /** The only node this device creates here is a conflict copy. */
  async createNode(): Promise<{ node_id: string; rev: number }> {
    return { node_id: `new-${++this.created}`, rev: ++this.rev };
  }

  async moveNode(): Promise<never> {
    throw new Error('nothing here moves a node from this device');
  }

  async deleteNode(): Promise<never> {
    throw new Error('nothing here deletes a node');
  }
}

/** This device had `old.md` in step as `base`; another one has renamed it to `to` since. */
const renamedElsewhere = (local: string, { to = 'new.md', foldCase = false } = {}) => {
  const server = new NoteServer('old.md', 'base');
  const vault = new CountingVault({ foldCase });
  vault.seed('old.md', local);
  const store = new Store({
    cursor: 'cursor',
    nodes: { 'old.md': { nodeId, rev: 2, plainHash: toHex(sha256(utf8('base'))), address: server.currentAddress } },
  });
  server.rename(to);
  const engine = new SyncEngine(server, vaultId, scopesOf(openedWith(V), V.kv), vault, store);
  return { server, vault, store, engine };
};

describe('a remote rename met by a local edit whose upload fails', () => {
  for (const call of ['putContent', 'putBlob'] as const) {
    it(`sends the edit on the next pass when ${call} was refused once`, async () => {
      const { server, vault, engine } = renamedElsewhere('base, edited here');
      server.refuseOnce = call;

      const first = await engine.sync();
      assert.equal(first.errors.length, 1, 'the refusal is reported');
      assert.equal(vault.contents('new.md'), 'base, edited here', 'the file followed the rename');
      assert.equal(server.text(), 'base');

      const second = await engine.sync();
      assert.deepEqual(second.errors, []);
      assert.deepEqual(second.pushed, [{ path: 'new.md' }], 'the edit still counts as unsent');
      assert.equal(server.text(), 'base, edited here');
    });
  }

  it('sends it after a rename that changed only the letter case, too', async () => {
    // Renamed in place, so the timestamp does not move: a hint recorded here would match exactly.
    const { server, engine } = renamedElsewhere('base, edited here', { to: 'Old.md', foldCase: true });
    server.refuseOnce = 'putContent';

    await engine.sync();
    await engine.sync();

    assert.equal(server.text(), 'base, edited here');
  });

  it('keeps both versions when somebody edits the note before the next pass', async () => {
    const { server, vault, engine } = renamedElsewhere('base, edited here');
    server.refuseOnce = 'putContent';

    await engine.sync();
    server.edit('edited there');
    const second = await engine.sync();

    assert.equal(second.conflicts.length, 1, 'both sides moved from a common base');
    assert.equal(vault.contents('new.md'), 'edited there');
    assert.equal(vault.contents(second.conflicts[0]!.conflictPath), 'base, edited here', 'this device’s work survives');
  });

  it('keeps both versions when the note was renamed AND edited there before the first pass', async () => {
    // The base of the next write is what this device last synchronised. Recording the address the
    // server has now would make the precondition pass, and the edit made there would be overwritten.
    const { server, vault, engine } = renamedElsewhere('base, edited here');
    server.edit('edited there');
    server.refuseOnce = 'putContent';

    await engine.sync();
    const second = await engine.sync();

    assert.equal(server.text(), 'edited there', 'not written over');
    assert.equal(second.conflicts.length, 1);
    assert.equal(vault.contents('new.md'), 'edited there');
    assert.equal(vault.contents(second.conflicts[0]!.conflictPath), 'base, edited here');
  });
});

describe('a note renamed and edited elsewhere, untouched here', () => {
  it('arrives under its new name with its new content, in one pass', async () => {
    const { server, vault, engine } = renamedElsewhere('base');
    server.edit('edited there');

    const report = await engine.sync();

    assert.deepEqual(report.errors, []);
    assert.deepEqual(vault.paths(), ['new.md']);
    assert.equal(vault.contents('new.md'), 'edited there');
    assert.deepEqual(report.conflicts, []);
    assert.deepEqual(report.pulled.map((p) => p.isNew), [false], 'changed, not new: this device had it as old.md');
  });

  it('is pulled on the next pass when the download failed', async () => {
    const { server, vault, engine } = renamedElsewhere('base');
    server.edit('edited there');
    server.refuseOnce = 'getBlob';

    const first = await engine.sync();
    assert.equal(first.errors.length, 1);
    assert.equal(vault.contents('new.md'), 'base', 'the old text, under the new name');

    await engine.sync();
    assert.equal(vault.contents('new.md'), 'edited there');
  });

  it('under a restore this device’s copy goes up instead — the server’s is the older one', async () => {
    const { server, vault, engine } = renamedElsewhere('base');
    server.edit('from the backup');
    server.probe = { rejected: true, reason: 'restore' };

    await engine.sync();

    assert.equal(vault.contents('new.md'), 'base');
    assert.equal(server.text(), 'base');
  });

  it('costs nothing more when only the name changed: no transfer, and no read next time', async () => {
    const { vault, engine } = renamedElsewhere('base');

    const report = await engine.sync();
    assert.deepEqual([report.pulled, report.pushed, report.errors], [[], [], []]);

    vault.reads = 0;
    await engine.sync();
    assert.equal(vault.reads, 0);
  });
});

describe('an edit saved while the pass was on its way to the renamed file', () => {
  /** The edit lands after the pass measured the file and before its turn comes. */
  const editedMidPass = (over?: Parameters<typeof renamedElsewhere>[1]) => {
    const rig = renamedElsewhere('base', over);
    const { server, vault } = rig;
    const walk = server.dedupLookup.bind(server);
    server.dedupLookup = async () => {
      if (vault.contents('old.md') === 'base') vault.seed('old.md', 'base, edited just now');
      return walk();
    };
    return rig;
  };

  for (const over of [{}, { to: 'Old.md', foldCase: true }]) {
    it(`is sent${'to' in over ? ', after a change of letter case too' : ''}`, async () => {
      const { server, engine } = editedMidPass(over);

      await engine.sync();
      await engine.sync();

      assert.equal(server.text(), 'base, edited just now');
    });
  }

  it('is kept beside the version that was written there', async () => {
    const { server, vault, engine } = editedMidPass();
    server.edit('edited there');

    const report = await engine.sync();

    assert.equal(vault.contents('new.md'), 'edited there');
    assert.equal(report.conflicts.length, 1);
    assert.equal(vault.contents(report.conflicts[0]!.conflictPath), 'base, edited just now');
  });
});
