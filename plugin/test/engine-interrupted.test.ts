/**
 * A pass the app did not live to finish (issue #533).
 *
 * A phone kills a suspended app whenever it likes, and a pass is where it spends its time. What the pass
 * had pulled is on disk by then; what it had recorded is whatever reached the store. A file on disk that
 * the state does not describe reads as this device's own edit, and once the server has moved on that is a
 * conflict copy of text nobody here wrote.
 */
import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';
import type { PutContentBody } from '@syncserver/shared';
import type { PutConflict } from '../src/api/client.js';
import { randomBytes } from '../src/crypto/bytes.js';
import { RECORD_MS, SyncEngine } from '../src/engine/engine.js';
import { FakeVault } from './fake-vault.js';
import { OneFileWire, openedWith, Store, type VaultConstants } from './one-file-wire.js';
import { scopesOf } from './vault-scopes.js';

const constants: VaultConstants = { vaultId: 'v', rootNodeId: 'root', scopeId: 'scope', kv: randomBytes(32) };
const CONTINUOUS = { changes: [], events: [], next_cursor: 'c', has_more: false };

/** A server whose content precondition is real, and whose blob reads can be made never to come back. */
class Server extends OneFileWire {
  hangAfter = Infinity;
  private reads = 0;

  override async getBlob(address: string): Promise<Uint8Array | undefined> {
    if (++this.reads > this.hangAfter) return new Promise(() => {});
    return super.getBlob(address);
  }

  async refuseStale(nodeId: string, body: PutContentBody): Promise<{ rev: number } | PutConflict> {
    const { nodes } = await this.listNodes();
    const now = nodes.find((n) => n.node_id === nodeId)!;
    return body.base_sha256 === now.sha256 ? { rev: 20 } : { conflict: 'base_mismatch', sha256: now.sha256!, rev: now.rev };
  }
}

const serverWith = (texts: Record<string, string>, rev: number, answer: ConstructorParameters<typeof OneFileWire>[2] = CONTINUOUS): Server => {
  const files = Object.entries(texts).map(([path, text]) => ({ path, text, nodeId: `node-${path}`, rev }));
  const server = new Server(constants, files, answer);
  server.putContent = ((_v: string, nodeId: string, body: PutContentBody) => server.refuseStale(nodeId, body)) as typeof server.putContent;
  return server;
};

const engine = (server: Server, vault: FakeVault, store: Store): SyncEngine =>
  new SyncEngine(server, constants.vaultId, scopesOf(openedWith(constants), constants.kv), vault, store, 'phone');

/** Start a pass and abandon it once it stops getting anywhere, which is what a killed app leaves. */
const interrupted = async (server: Server, vault: FakeVault, store: Store, reads = 1): Promise<void> => {
  server.hangAfter = reads;
  void engine(server, vault, store).sync();
  await new Promise((r) => setTimeout(r, 50));
};

describe('a pass interrupted after it pulled a file', () => {
  it('leaves a file the server changed again as the server has it, not as a conflict', async () => {
    const vault = new FakeVault();
    const store = new Store({ nodes: {} });
    await engine(serverWith({ 'a.md': 'one', 'b.md': 'one' }, 1), vault, store).sync();

    await interrupted(serverWith({ 'a.md': 'two', 'b.md': 'two' }, 2), vault, store);
    assert.equal(vault.contents('a.md'), 'two', 'the premise: the pull reached the disk');
    assert.equal(vault.contents('b.md'), 'one', 'and the pass went no further');

    const report = await engine(serverWith({ 'a.md': 'three', 'b.md': 'three' }, 3), vault, store).sync();
    assert.deepEqual(report.conflicts, []);
    assert.deepEqual(vault.paths(), ['a.md', 'b.md']);
    assert.equal(vault.contents('a.md'), 'three');
  });

  it('does the same on the first pass this device ever made', async () => {
    const vault = new FakeVault();
    const store = new Store({ nodes: {} });
    await interrupted(serverWith({ 'a.md': 'one', 'b.md': 'one' }, 1), vault, store);
    assert.equal(vault.contents('a.md'), 'one');

    const report = await engine(serverWith({ 'a.md': 'two', 'b.md': 'two' }, 2), vault, store).sync();
    assert.deepEqual(report.conflicts, []);
    assert.equal(vault.contents('a.md'), 'two');
  });

  it('keeps the cursor it came with, so the next pass still meets a restored server as one', async () => {
    const vault = new FakeVault();
    const store = new Store({ nodes: {} });
    await engine(serverWith({ 'a.md': 'one', 'b.md': 'one' }, 1), vault, store).sync();
    store.state.cursor = 'before the restore';

    vault.seed('a.md', 'edited here', 1);
    // The push of `a.md` is done and recorded; `c.md`, which only the server has, never arrives.
    const restored = serverWith({ 'a.md': 'one', 'b.md': 'one', 'c.md': 'one' }, 1, { rejected: true, reason: 'restore' });
    const before = store.state.nodes['a.md'];
    await interrupted(restored, vault, store, 0);

    assert.notDeepEqual(store.state.nodes['a.md'], before, 'the premise: the pass recorded something');
    assert.equal(store.state.cursor, 'before the restore');
  });

  it('gives a first pass its cursor along with its first files', async () => {
    const store = new Store({ nodes: {} });
    await interrupted(serverWith({ 'a.md': 'one', 'b.md': 'one' }, 1), new FakeVault(), store);
    assert.deepEqual(Object.keys(store.state.nodes), ['a.md']);
    assert.equal(store.state.cursor, 'cursor-new');
  });
});

describe('what recording costs', () => {
  it('is a save now and then, not one per file', async (t) => {
    mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
    t.after(() => mock.timers.reset());
    let saves = 0;
    const store = new Store({ nodes: {} });
    const save = store.save.bind(store);
    store.save = async (state) => {
      saves++;
      await save(state);
    };
    const texts = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`${i}.md`, `${i}`]));
    const server = serverWith(texts, 1);
    const getBlob = server.getBlob.bind(server);
    server.getBlob = async (address) => {
      mock.timers.tick(RECORD_MS / 5);
      return getBlob(address);
    };
    await engine(server, new FakeVault(), store).sync();
    assert.equal(saves, 5, 'one at the first file, one every two seconds, one at the end');
  });

  it('is nothing at all for a pass that had nothing to do', async () => {
    const vault = new FakeVault();
    const store = new Store({ nodes: {} });
    const server = serverWith({ 'a.md': 'one' }, 1);
    await engine(server, vault, store).sync();
    let saves = 0;
    store.save = async () => void saves++;
    await engine(server, vault, store).sync();
    assert.equal(saves, 1, 'only the one at the end');
  });
});
