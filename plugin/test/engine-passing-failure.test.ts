/**
 * Which failures a pass reports as ending by themselves (issue #532).
 *
 * The coordinator starts another pass on that word alone, so both halves matter: a backup's refusal
 * left unmarked strands the edit, and a real refusal marked as passing is asked for ever.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ApiError, isPassing } from '../src/api/client.js';
import { UnreachableError } from '../src/api/transport.js';
import { randomBytes } from '../src/crypto/bytes.js';
import { SyncEngine } from '../src/engine/engine.js';
import { FakeVault } from './fake-vault.js';
import { OneFileWire, openedWith, Store, type VaultConstants } from './one-file-wire.js';
import { scopesOf } from './vault-scopes.js';

const CONTINUOUS = { changes: [], events: [], next_cursor: 'c', has_more: false };

describe('a write the server refused', () => {
  for (const [status, code, passing] of [
    [503, 'backup_in_progress', true],
    [403, 'account_frozen', undefined],
  ] as const) {
    it(`${status} ${code} is ${passing ? '' : 'not '}reported as passing`, async () => {
      const constants: VaultConstants = { vaultId: 'v', rootNodeId: 'root', scopeId: 'scope', kv: randomBytes(32) };
      const wire = new OneFileWire(constants, [], CONTINUOUS);
      wire.putBlob = async () => {
        throw new ApiError(status, code, '');
      };
      const vault = new FakeVault();
      vault.seed('note.md', 'text');
      const engine = new SyncEngine(wire, 'v', scopesOf(openedWith(constants), constants.kv), vault, new Store({ nodes: {} }));

      const report = await engine.sync();
      assert.deepEqual(report.errors.map((e) => [e.path, e.passing]), [['note.md', passing]]);
    });
  }

  it('counts no answer at all as passing, and an ordinary error as not', () => {
    assert.equal(isPassing(new UnreachableError('https://s', 'timed out')), true);
    assert.equal(isPassing(new Error('no such file')), false);
  });
});
