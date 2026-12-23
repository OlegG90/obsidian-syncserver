/**
 * A file Obsidian would not trash is not reported as trashed.
 *
 * Nothing from `obsidian` is imported at runtime, so each version's `trashFile` can be stood in for.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { TFile } from 'obsidian';

import { trashFile } from '../src/obsidian/trash.js';

const file = { name: 'Plan (conflict 2026-12-23 laptop).md' } as TFile;
const noVault = { trash: () => assert.fail('the vault’s own trash ignores the person’s setting') };

describe('deleting a file through Obsidian', () => {
  it('says the file is still there when the trash refuses it', async () => {
    await assert.rejects(trashFile({ trashFile: async () => false }, noVault, file), (e: Error) => {
      assert.ok(e.message.includes(file.name), 'names the file');
      assert.match(e.message, /still in the vault/);
      return true;
    });
  });

  it('takes both a yes and an older Obsidian’s silence as done', async () => {
    await trashFile({ trashFile: async () => true }, noVault, file);
    await trashFile({ trashFile: async () => undefined }, noVault, file);
  });

  it('calls trashFile on its own object, which is where Obsidian keeps the setting', async () => {
    const files = {
      asked: [] as TFile[],
      async trashFile(f: TFile) {
        this.asked.push(f);
        return true;
      },
    };
    await trashFile(files, noVault, file);
    assert.deepEqual(files.asked, [file]);
  });

  it('uses the system trash where trashFile does not exist', async () => {
    const calls: [unknown, boolean][] = [];
    await trashFile({}, { trash: async (f, system) => void calls.push([f, system]) }, file);
    assert.deepEqual(calls, [[file, true]]);
  });
});
