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
import { OneFileWire, openedWith, Store, type ServerFile, type VaultConstants } from './one-file-wire.js';
import { RENAME_MIN_BYTES } from '../src/engine/rename.js';
import { row } from './wire-shapes.js';
import { scopesOf } from './vault-scopes.js';

const constants: VaultConstants = { vaultId: 'v', rootNodeId: 'root', scopeId: 'scope', kv: randomBytes(32) };
const CONTINUOUS = { changes: [], events: [], next_cursor: 'c', has_more: false };

/** A server whose content precondition is real, and whose blob reads can be made never to come back. */
class Server extends OneFileWire {
  constructor(private readonly files: ServerFile[], answer: ConstructorParameters<typeof OneFileWire>[2]) {
    super(constants, files, answer);
  }

  hangAfter = Infinity;
  private reads = 0;
  private stop!: () => void;
  /** Settles when the pass has stopped getting anywhere. */
  readonly hung = new Promise<void>((resolve) => (this.stop = resolve));

  /** The one-file wire keeps everything at the root; here a path with a folder in it gets the folder. */
  override async listNodes(): ReturnType<OneFileWire['listNodes']> {
    const { nodes, snapshot } = await super.listNodes();
    const folders = new Set(this.files.filter((f) => f.path.includes('/')).map((f) => f.path.split('/')[0]!));
    const { kv: key, scopeId, rootNodeId } = constants;
    return {
      snapshot,
      nodes: [
        ...nodes.filter((n) => !this.files.some((f) => f.nodeId === n.node_id && f.path.includes('/'))),
        ...[...folders].map((name) => row({ nodeId: `folder-${name}`, parentId: rootNodeId, name, key, scopeId, rev: 1 })),
        ...nodes.flatMap((n) => {
          const [folder, name] = this.files.find((f) => f.nodeId === n.node_id)?.path.split('/') ?? [];
          if (!folder || !name) return [];
          const content = { sha256: n.sha256!, size: n.size! };
          return [row({ nodeId: n.node_id, parentId: `folder-${folder}`, name, key, scopeId, rev: n.rev, content })];
        }),
      ],
    };
  }

  override async getBlob(address: string): Promise<Uint8Array | undefined> {
    if (++this.reads > this.hangAfter) {
      this.stop();
      return new Promise(() => {});
    }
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
  const server = new Server(files, answer);
  server.putContent = ((_v: string, nodeId: string, body: PutContentBody) => server.refuseStale(nodeId, body)) as typeof server.putContent;
  return server;
};

const engine = (server: Server, vault: FakeVault, store: Store): SyncEngine =>
  new SyncEngine(server, constants.vaultId, scopesOf(openedWith(constants), constants.kv), vault, store, 'phone');

/** Start a pass and abandon it at a blob read that never returns, which is what a killed app leaves. */
const interrupted = async (server: Server, vault: FakeVault, store: Store, reads = 1): Promise<void> => {
  server.hangAfter = reads;
  void engine(server, vault, store).sync();
  await server.hung;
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

  it('records the cursor of its walk along with the files', async () => {
    const store = new Store({ nodes: {}, cursor: 'cursor-old' });
    await interrupted(serverWith({ 'a.md': 'one', 'b.md': 'one' }, 1), new FakeVault(), store);
    assert.deepEqual(Object.keys(store.state.nodes), ['a.md']);
    assert.equal(store.state.cursor, 'cursor-new');
  });

  it('remembers a folder it had renamed', async () => {
    const vault = new FakeVault();
    const store = new Store({ nodes: {} });
    const long = 'x'.repeat(RENAME_MIN_BYTES);
    await engine(serverWith({ 'old/a.md': long }, 1), vault, store).sync();
    await vault.rename('old/a.md', 'new/a.md');

    await interrupted(serverWith({ 'old/a.md': long, 'z.md': 'one' }, 1), vault, store, 0);
    assert.deepEqual(Object.keys(store.state.nodes), ['new/a.md']);
  });
});

describe('a pass interrupted while the local copy is preferred', () => {
  const RESTORED = { rejected: true, reason: 'restore' } as const;

  it('does not let the next one write over what another device did in between', async () => {
    const vault = new FakeVault();
    const store = new Store({ nodes: {}, cursor: 'before the restore' });
    await interrupted(serverWith({ 'a.md': 'one', 'b.md': 'one' }, 1, RESTORED), vault, store);
    assert.equal(vault.contents('a.md'), 'one', 'the premise: the pull reached the disk');
    assert.equal(store.state.cursor, 'before the restore', 'the next pass has to meet the restore again');

    const report = await engine(serverWith({ 'a.md': 'two', 'b.md': 'one' }, 2, RESTORED), vault, store).sync();
    assert.equal(vault.contents('a.md'), 'two');
    assert.ok(!report.pushed.some((p) => p.path === 'a.md'), 'the older text did not go up over it');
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
