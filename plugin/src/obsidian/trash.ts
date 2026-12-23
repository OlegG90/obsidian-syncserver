/**
 * Deleting a file the way the person asked Obsidian to, and noticing when it did not happen.
 */
import type { TFile, Vault } from 'obsidian';

/**
 * The part of `FileManager` this needs. `trashFile` is `@since 1.6.6` and this plugin's floor is
 * 1.5.0, so it may be absent; from 1.15.1 it answers whether the file went, and before that nothing.
 */
export interface FileTrash {
  trashFile?(file: TFile): Promise<boolean | void>;
}

/**
 * To the trash the person chose in Obsidian's settings, or an error saying the file is still there.
 *
 * **A refusal is an answer, not an exception.** When the system trash will not take a file, Obsidian
 * keeps it and resolves `false`, and a caller that only awaits goes on to announce a deletion that
 * did not happen. Only `false` is that: `undefined` is an older Obsidian that never said.
 *
 * Without `trashFile`, the system trash is what deleting a file did.
 */
export const trashFile = async (files: FileTrash, vault: Pick<Vault, 'trash'>, file: TFile): Promise<void> => {
  if (!files.trashFile) return vault.trash(file, true);
  if ((await files.trashFile(file)) === false)
    throw new Error(
      `“${file.name}” would not go to the trash and is still in the vault. ` +
        'Delete it by hand, or choose another trash under “Deleted files” in Obsidian’s settings.',
    );
};
