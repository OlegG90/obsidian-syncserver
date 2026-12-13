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

interface Note {
  /** What this device last synchronised; absent for a file the server has never seen. */
  synced?: string;
  /** What is on disk here, when it is not `synced`. */
  local?: string;
  /** Where the note is on the server now; absent when it was deleted there. */
  movedTo?: string;
}

const world = (notes: Record<string, Note>, reversed: boolean, options: { foldCase?: boolean } = {}, vault: FakeVault = new FakeVault(options)) => {
  const server = new NotesServer(V);
  const store = new Store({ cursor: 'cursor', nodes: {} });
  const entries = Object.entries(notes);
  for (const [path, n] of reversed ? entries.reverse() : entries) {
    vault.seed(path, n.local ?? n.synced!);
    if (n.synced === undefined) continue;
    const id = `node-${path}`;
    const address = server.put(id, path, n.synced);
    const at = server.nodes.get(id)!;
    store.state.nodes[path] = { nodeId: id, rev: at.rev, plainHash: toHex(sha256(utf8(n.synced))), address };
    if (n.movedTo === undefined) server.nodes.delete(id);
    else Object.assign(at, { path: n.movedTo, rev: at.rev + 10 });
  }
  const engine = new SyncEngine(server, vaultId, scopesOf(openedWith(V), V.kv), vault, store);
  const here = (): Record<string, string> => Object.fromEntries(vault.paths().map((p) => [p, vault.contents(p)!]));
  return { server, vault, store, engine, here };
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

    it('by the same name in other letter case, where that is one name: that file is kept too', async () => {
      const { server, engine, here } = world({ 'a.md': { synced: 'A', movedTo: 'B.md' }, 'b.md': { local: 'mine' } }, reversed, { foldCase: true });

      const report = await engine.sync();

      assert.equal(report.conflicts.length, 1);
      assert.deepEqual(here(), { 'B.md': 'A', [report.conflicts[0]!.conflictPath]: 'mine' });
      assert.deepEqual(server.notes(), here());
    });

    it('by a file the server has never seen, while the note itself is in conflict: three texts, three files', async () => {
      const { server, engine, here } = world({ 'a.md': { synced: 'A', local: 'A edited', movedTo: 'b.md' }, 'b.md': { local: 'mine' } }, reversed);
      server.put('node-a.md', 'b.md', 'A edited there');

      const report = await engine.sync();

      assert.deepEqual(report.errors, []);
      assert.deepEqual(Object.values(here()).sort(), ['A edited', 'A edited there', 'mine']);
      assert.equal(here()['b.md'], 'A edited there');
      assert.deepEqual(server.notes(), here());
    });
  });
}

describe('an old name left behind by a pass that could not remove it', () => {
  it('does not take back what has been typed under the new one', async () => {
    const { server, vault, store, engine, here } = world({ 'a.md': { synced: 'A', movedTo: 'b.md' } }, false);
    const known = store.state.nodes['a.md']!;
    store.state.nodes['b.md'] = { ...known };
    vault.seed('b.md', 'typed since');

    const report = await engine.sync();

    assert.deepEqual([report.errors, report.conflicts], [[], []]);
    assert.deepEqual(here(), { 'b.md': 'typed since' });
    assert.deepEqual(server.notes(), here());
  });
});

/**
 * The app is killed half-way, after any one step on disk: the vault is as that step left it, and the state
 * and the server are as they were before the pass, since it saves at its end and these send nothing.
 *
 * What may not happen is one note's text being taken for an edit of another — which would reach every
 * device, and which only a pass that starts in the middle can do.
 */
describe('following renames, killed after any step', () => {
  class SteppedVault extends FakeVault {
    readonly steps: Record<string, string>[] = [];
    private snap(): void {
      this.steps.push(Object.fromEntries(this.paths().map((p) => [p, this.contents(p)!])));
    }
    override async write(path: string, bytes: Uint8Array): Promise<void> {
      await super.write(path, bytes);
      this.snap();
    }
    override async delete(path: string): Promise<void> {
      await super.delete(path);
      this.snap();
    }
  }

  const scenarios: Record<string, Record<string, Note>> = {
    'a chain': { 'a.md': { synced: 'A', movedTo: 'b.md' }, 'b.md': { synced: 'B', movedTo: 'c.md' } },
    'a swap': { 'a.md': { synced: 'A', movedTo: 'b.md' }, 'b.md': { synced: 'B', movedTo: 'a.md' } },
    'a circle': {
      'a.md': { synced: 'A', movedTo: 'b.md' }, 'b.md': { synced: 'B', movedTo: 'c.md' }, 'c.md': { synced: 'C', movedTo: 'a.md' },
    },
  };

  for (const [name, notes] of Object.entries(scenarios)) {
    for (const reversed of [false, true]) {
      it(`${name}${reversed ? ', walked from the last' : ''}`, async () => {
        const whole = world(notes, reversed, {}, new SteppedVault());
        await whole.engine.sync();
        const { steps } = whole.vault as SteppedVault;
        assert.ok(steps.length > 1);

        for (const [i, left] of steps.entries()) {
          const { server, vault, engine, here } = world(notes, reversed);
          const names = server.notes();
          for (const p of vault.paths()) await vault.delete(p);
          for (const [p, text] of Object.entries(left)) vault.seed(p, text);

          await engine.sync();
          await engine.sync();

          const at = `after step ${i + 1}: ${JSON.stringify(left)}`;
          for (const [p, text] of Object.entries(names)) assert.equal(server.notes()[p], text, `${p} on the server, ${at}`);
          assert.deepEqual(here(), server.notes(), at);
        }
      });
    }
  }
});
