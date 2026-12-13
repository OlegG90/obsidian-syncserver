/**
 * A note renamed elsewhere, arriving at a name something here already has.
 *
 * Who holds the name decides what may happen to it: a note that was itself renamed, a note deleted
 * there, or a file the server has never seen. What is asserted is the same for all of them — nothing
 * that exists only on this device is lost, and nothing that does not is turned into a conflict copy.
 *
 * Each scenario runs with the notes walked in both orders, because the walk takes them in the order the
 * vault lists them and the answer may not depend on it.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Change, Delta } from '@syncserver/shared';
import { sha256 } from '@noble/hashes/sha2.js';

import { vaultKey } from '../src/crypto/account.js';
import { openBlob, sealBlob } from '../src/crypto/blob.js';
import { fromUtf8, randomBytes, toHex, utf8 } from '../src/crypto/bytes.js';
import { decryptName, unwrapContentKey } from '../src/crypto/scope.js';
import { SyncEngine } from '../src/engine/engine.js';
import type { VaultWire } from '../src/engine/wire.js';
import { FakeVault } from './fake-vault.js';
import { openedWith, Store, type VaultConstants } from './one-file-wire.js';
import { scopesOf } from './vault-scopes.js';
import { envelopesFor, rootRow, row } from './wire-shapes.js';

const vaultId = '11111111-1111-4111-8111-111111111111';
const V: VaultConstants = { vaultId, rootNodeId: 'root', scopeId: 'scope-vault', kv: vaultKey(randomBytes(32), vaultId) };

interface Node {
  path: string;
  address: string;
  rev: number;
}

/** Notes at the root of a vault, kept as a server keeps them: one name each, writes against a base. */
class NotesServer implements VaultWire {
  readonly nodes = new Map<string, Node>();
  private readonly blobs = new Map<string, { bytes: Uint8Array; contentKey?: Uint8Array }>();
  /** Nodes whose next write is refused once. */
  readonly refuseOnce = new Set<string>();
  private rev = 1;

  put(id: string, path: string, text: string): void {
    const s = sealBlob(utf8(text));
    this.blobs.set(s.sha256, { bytes: s.bytes, contentKey: s.contentKey });
    this.nodes.set(id, { path, address: s.sha256, rev: ++this.rev });
  }

  /** Every note by its name, as another device would read them. */
  notes(): Record<string, string> {
    const read = (n: Node): string => {
      const b = this.blobs.get(n.address)!;
      return fromUtf8(openBlob(b.contentKey!, b.bytes));
    };
    return Object.fromEntries([...this.nodes.values()].map((n) => [n.path, read(n)]).sort());
  }

  async listNodes(): Promise<{ nodes: Change[]; snapshot: string }> {
    const rows = [...this.nodes].map(([nodeId, n]) =>
      row({
        nodeId, parentId: V.rootNodeId, name: n.path, key: V.kv, scopeId: V.scopeId, rev: n.rev,
        content: { sha256: n.address, size: this.blobs.get(n.address)!.bytes.length },
      }));
    return { nodes: [rootRow(V.rootNodeId), ...rows], snapshot: 'cursor' };
  }

  /** `has_more`, so the probe is never quiet and every pass walks the tree as it is by then. */
  async delta(): Promise<Delta> {
    return { changes: [], events: [], next_cursor: 'cursor', has_more: true };
  }

  async dedupLookup(): Promise<Map<string, string>> {
    return new Map();
  }

  async putBlob(sealed: { sha256: string; bytes: Uint8Array }): Promise<{ sha256: string; size: number }> {
    this.blobs.set(sealed.sha256, { bytes: sealed.bytes });
    return { sha256: sealed.sha256, size: sealed.bytes.length };
  }

  async getBlob(address: string): Promise<Uint8Array | undefined> {
    return this.blobs.get(address)?.bytes;
  }

  async blobKeys(_v: string, addresses: string[]) {
    const offers = [...this.blobs].flatMap(([address, b]) =>
      b.contentKey ? [{ sha256: address, contentKey: b.contentKey, scopeId: V.scopeId, key: V.kv }] : []);
    return envelopesFor(offers, addresses);
  }

  private keep(envelopes: readonly { sha256: string; wrapped_key: string }[] = []): void {
    for (const e of envelopes) this.blobs.get(e.sha256)!.contentKey = unwrapContentKey(V.kv, e.wrapped_key);
  }

  putContent: VaultWire['putContent'] = async (_v, nodeId, body) => {
    if (this.refuseOnce.delete(nodeId)) throw new Error('503 backup_in_progress');
    const n = this.nodes.get(nodeId)!;
    if (body.base_sha256 !== n.address) return { conflict: 'base_mismatch', sha256: n.address, rev: n.rev };
    this.keep(body.blob_envelopes);
    n.address = body.sha256;
    n.rev = ++this.rev;
    return { rev: n.rev };
  };

  createNode: VaultWire['createNode'] = async (_v, body) => {
    const path = decryptName(V.kv, body.name_enc);
    if ([...this.nodes.values()].some((n) => n.path === path)) throw new Error(`409 name_taken: ${path}`);
    this.keep(body.blob_envelopes);
    const id = `new-${++this.rev}`;
    this.nodes.set(id, { path, address: body.sha256!, rev: this.rev });
    return { node_id: id, rev: this.rev };
  };

  async moveNode(): Promise<never> {
    throw new Error('nothing here moves a node from this device');
  }

  async deleteNode(): Promise<never> {
    throw new Error('nothing here deletes a node from this device');
  }
}

interface Note {
  /** What this device last synchronised; absent for a file the server has never seen. */
  synced?: string;
  /** What is on disk here, when it is not `synced`. */
  local?: string;
  /** Where the note is on the server now; absent when it was deleted there. */
  movedTo?: string;
}

const world = (notes: Record<string, Note>, reversed: boolean, options: { foldCase?: boolean } = {}) => {
  const server = new NotesServer();
  const vault = new FakeVault(options);
  const store = new Store({ cursor: 'cursor', nodes: {} });
  const entries = Object.entries(notes);
  for (const [path, n] of reversed ? entries.reverse() : entries) {
    vault.seed(path, n.local ?? n.synced!);
    if (n.synced === undefined) continue;
    const id = `node-${path}`;
    server.put(id, path, n.synced);
    const at = server.nodes.get(id)!;
    store.state.nodes[path] = { nodeId: id, rev: at.rev, plainHash: toHex(sha256(utf8(n.synced))), address: at.address };
    if (n.movedTo === undefined) server.nodes.delete(id);
    else Object.assign(at, { path: n.movedTo, rev: at.rev + 10 });
  }
  const engine = new SyncEngine(server, vaultId, scopesOf(openedWith(V), V.kv), vault, store);
  const here = (): Record<string, string> => Object.fromEntries(vault.paths().map((p) => [p, vault.contents(p)!]));
  return { server, vault, engine, here };
};

for (const reversed of [false, true]) {
  describe(`a name that is taken, walked ${reversed ? 'from the last note' : 'from the first note'}`, () => {
    it('by a file the server has never seen: that file is kept beside it, and sent', async () => {
      const { server, engine, here } = world({ 'a.md': { synced: 'A', movedTo: 'b.md' }, 'b.md': { local: 'mine' } }, reversed);

      const report = await engine.sync();

      assert.deepEqual(report.errors, []);
      assert.deepEqual(report.conflicts.map((c) => c.path), ['b.md']);
      assert.deepEqual(here(), { 'b.md': 'A', [report.conflicts[0]!.conflictPath]: 'mine' });
      assert.deepEqual(server.notes(), here());
    });

    it('by a file holding the same text: one note, no copy', async () => {
      const { server, engine, here } = world({ 'a.md': { synced: 'A', movedTo: 'b.md' }, 'b.md': { local: 'A' } }, reversed);

      const report = await engine.sync();

      assert.deepEqual([report.errors, report.conflicts], [[], []]);
      assert.deepEqual(here(), { 'b.md': 'A' });
      assert.deepEqual(server.notes(), here());
    });

    it('by a note renamed in its turn: both follow', async () => {
      const { engine, here } = world({
        'a.md': { synced: 'A', movedTo: 'b.md' }, 'b.md': { synced: 'B', movedTo: 'c.md' }, 'c.md': { synced: 'C', movedTo: 'd.md' },
      }, reversed);

      const report = await engine.sync();

      assert.deepEqual([report.errors, report.conflicts], [[], []]);
      assert.deepEqual(here(), { 'b.md': 'A', 'c.md': 'B', 'd.md': 'C' });
    });

    it('by a note renamed in its turn and edited here: the edit goes with it', async () => {
      const { server, engine, here } = world({
        'a.md': { synced: 'A', movedTo: 'b.md' }, 'b.md': { synced: 'B', local: 'B edited', movedTo: 'c.md' },
      }, reversed);

      const report = await engine.sync();

      assert.deepEqual([report.errors, report.conflicts], [[], []]);
      assert.deepEqual(here(), { 'b.md': 'A', 'c.md': 'B edited' });
      assert.deepEqual(server.notes(), here());
    });

    it('by a note renamed in its turn whose edit is refused: only that edit waits', async () => {
      const { server, engine, here } = world({
        'a.md': { synced: 'A', movedTo: 'b.md' }, 'b.md': { synced: 'B', local: 'B edited', movedTo: 'c.md' },
      }, reversed);
      server.refuseOnce.add('node-b.md');

      const first = await engine.sync();
      assert.equal(first.errors.length, 1);
      assert.deepEqual(here(), { 'b.md': 'A', 'c.md': 'B edited' });

      const second = await engine.sync();
      assert.deepEqual([second.errors, second.conflicts], [[], []]);
      assert.deepEqual(server.notes(), here());
    });

    it('by the note it swapped names with', async () => {
      const { server, engine, here } = world({ 'a.md': { synced: 'A', movedTo: 'b.md' }, 'b.md': { synced: 'B', movedTo: 'a.md' } }, reversed);

      const report = await engine.sync();

      assert.deepEqual([report.errors, report.conflicts], [[], []]);
      assert.deepEqual(here(), { 'a.md': 'B', 'b.md': 'A' });
      assert.deepEqual(server.notes(), here());
    });

    it('by one of three that changed names in a circle', async () => {
      const { engine, here } = world({
        'a.md': { synced: 'A', movedTo: 'b.md' }, 'b.md': { synced: 'B', movedTo: 'c.md' }, 'c.md': { synced: 'C', movedTo: 'a.md' },
      }, reversed);

      const report = await engine.sync();

      assert.deepEqual([report.errors, report.conflicts], [[], []]);
      assert.deepEqual(here(), { 'a.md': 'C', 'b.md': 'A', 'c.md': 'B' });
    });

    it('by the note it swapped names with, both edited here: neither edit is lost', async () => {
      const { server, engine, here } = world({
        'a.md': { synced: 'A', local: 'A edited', movedTo: 'b.md' }, 'b.md': { synced: 'B', local: 'B edited', movedTo: 'a.md' },
      }, reversed);

      const report = await engine.sync();

      assert.deepEqual(report.errors, []);
      const texts = Object.values(here());
      assert.ok(texts.includes('A edited') && texts.includes('B edited'), JSON.stringify(here()));
      assert.deepEqual(server.notes(), here());
    });

    it('by a note deleted there: it goes, as it would have anyway', async () => {
      const { engine, here } = world({ 'a.md': { synced: 'A', movedTo: 'b.md' }, 'b.md': { synced: 'B' } }, reversed);

      const report = await engine.sync();

      assert.deepEqual([report.errors, report.conflicts], [[], []]);
      assert.deepEqual(here(), { 'b.md': 'A' });
    });

    it('by a note deleted there and edited here: the edit is kept', async () => {
      const { server, engine, here } = world({ 'a.md': { synced: 'A', movedTo: 'b.md' }, 'b.md': { synced: 'B', local: 'B edited' } }, reversed);

      const report = await engine.sync();

      assert.deepEqual(report.errors, []);
      assert.equal(report.conflicts.length, 1);
      assert.deepEqual(here(), { 'b.md': 'A', [report.conflicts[0]!.conflictPath]: 'B edited' });
      assert.deepEqual(server.notes(), here());
    });

    it('by a file whose name differs only in letter case, where that is another name', async () => {
      const { engine, here } = world({ 'a.md': { synced: 'A', movedTo: 'A.md' }, 'A.md': { local: 'mine' } }, reversed);

      const report = await engine.sync();

      assert.deepEqual(report.errors, []);
      assert.equal(report.conflicts.length, 1);
      assert.deepEqual(here(), { 'A.md': 'A', [report.conflicts[0]!.conflictPath]: 'mine' });
    });
  });
}

// One order only. Met first, that file goes up as a note of its own, and then the server holds two names
// this vault cannot hold at once — which no rename brought about and none of this can settle.
describe('a name that is taken where letter case does not count', () => {
  it('is the same name spelled in other case: that file is kept too', async () => {
    const { engine, here } = world({ 'a.md': { synced: 'A', movedTo: 'B.md' }, 'b.md': { local: 'mine' } }, false, { foldCase: true });

    const report = await engine.sync();

    assert.deepEqual(report.errors, []);
    assert.equal(report.conflicts.length, 1);
    assert.deepEqual(here(), { 'B.md': 'A', [report.conflicts[0]!.conflictPath]: 'mine' });
  });
});
