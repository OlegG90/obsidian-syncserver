/**
 * Asking for the passphrase: the one owner of the question, whoever needs the answer.
 *
 * A sync and a screen both need an open session, and they need it at the same moment more often than
 * it sounds: a window restored at startup reads the usage and the trash while somebody presses the
 * ribbon. Each used to ask for itself, so two identical windows opened one on top of the other. The
 * answer to the first opened the session and started the sync, and the second stayed on screen with
 * nobody left to close it — which reads as a passphrase that was not taken (issue #527).
 *
 * So there is one unlock in flight at a time, and whoever comes second waits for the question already
 * being asked. The whole of it is shared rather than the window alone: the session stays `locked`
 * until the login answers, so somebody arriving after the window closed would still find it locked
 * and ask again.
 *
 * Everything Obsidian is injected, for the reason `sync.ts` gives.
 */

export interface UnlockDeps {
  /** Throws `UnreachableError` when the server does not answer. */
  reachable(): Promise<void>;
  /** Ask for the passphrase; undefined means dismissed. */
  askPassphrase(): Promise<string | undefined>;
  /** Open the session with it. A passphrase that does not open the account is a throw. */
  open(passphrase: string): Promise<void>;
}

/**
 * Open the session, asking for the passphrase. False means the person dismissed the question; every
 * other failure throws, and reaches everybody who was waiting.
 */
export type Unlock = () => Promise<boolean>;

export const openUnlock = (deps: UnlockDeps): Unlock => {
  let inFlight: Promise<boolean> | undefined;

  const askAndOpen = async (): Promise<boolean> => {
    // Offline, the prompt and the unlock behind it can only end in "cannot be reached" — after a
    // passphrase typed for nothing and a second of Argon2id on the thread that draws the window (#440).
    await deps.reachable();
    const passphrase = await deps.askPassphrase();
    if (!passphrase) return false;
    await deps.open(passphrase);
    return true;
  };

  return () =>
    (inFlight ??= askAndOpen().finally(() => {
      inFlight = undefined;
    }));
};
