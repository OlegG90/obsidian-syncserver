/**
 * Which failures a pass reports as ending by themselves (issue #532).
 *
 * The coordinator starts another pass on that word alone, so both halves matter: a backup's refusal
 * left unmarked strands the edit, and a real refusal marked as transient is asked again for nothing.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ApiError, isTransient } from '../src/api/client.js';
import { UnreachableError } from '../src/api/transport.js';
import { randomBytes } from '../src/crypto/bytes.js';
import { SyncEngine } from '../src/engine/engine.js';
import { FakeVault } from './fake-vault.js';
import { OneFileWire, openedWith, Store, type VaultConstants } from './one-file-wire.js';
import { scopesOf } from './vault-scopes.js';

const CONTINUOUS = { changes: [], events: [], next_cursor: 'c', has_more: false };

describe('a write the server refused', () => {
  for (const [status, code, transient] of [
    [503, 'backup_in_progress', true],
    [503, 'restore_pending', undefined],
    [413, 'frozen', undefined],
  ] as const) {
    it(`${status} ${code} is ${transient ? '' : 'not '}reported as transient`, async () => {
      const constants: VaultConstants = { vaultId: 'v', rootNodeId: 'root', scopeId: 'scope', kv: randomBytes(32) };
      const wire = new OneFileWire(constants, [], CONTINUOUS);
      wire.putBlob = async () => {
        throw new ApiError(status, code, '');
      };
      const vault = new FakeVault();
      vault.seed('note.md', 'text');
      const engine = new SyncEngine(wire, 'v', scopesOf(openedWith(constants), constants.kv), vault, new Store({ nodes: {} }));

      const report = await engine.sync();
      assert.deepEqual(report.errors.map((e) => [e.path, e.transient]), [['note.md', transient]]);
    });
  }

  it('counts no answer at all as transient, and an ordinary error as not', () => {
    assert.equal(isTransient(new UnreachableError('https://s', 'timed out')), true);
    assert.equal(isTransient(new Error('no such file')), false);
  });
});
