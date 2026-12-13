/**
 * The sync coordinator: the one owner of "run a pass".
 *
 * The flow used to live inside main.ts: syncNow() opened the session, built the engine,
 * ran it, rendered, and guarded against re-entry only in the push callback — a manual
 * "Sync now" while a push-triggered sync ran would start a second engine over the same
 * `data.state`, and the session's `use()` explicitly serves concurrent callers
 * (session.test.ts). The sequence has an owner now: unlock, one pass, render, with the
 * re-entry guard inside the module so every entry point shares it.
 *
 * The entry points differ in whether they may ask for the passphrase, and in what they do when
 * something else is running. A push notification is a hint (docs/04): it must never prompt, and it
 * waits its turn; so does the retry of a pass the server could not take. The manual command prompts when
 * locked and says so when a sync is already running.
 *
 * Everything Obsidian is injected, so the module is testable where the plugin class is
 * not (sync.test.ts).
 */
import type { PassOptions, SyncReport } from './engine/engine.js';
import { categories, eventSentence, priority, summary } from './engine/report.js';
import type { SyncPhase } from './obsidian/status.js';
import { exclusively, type Gate } from './gate.js';
import { isTransient } from './api/client.js';
import { errorText } from './error-text.js';
import type { Unlock } from './unlock.js';

export interface SyncCoordinatorDeps {
  /** The one gate every operation family shares — one operation at a time, across all of them. */
  gate: Gate;
  /** `'none'` before a connection exists, otherwise the session's own state. */
  sessionState(): 'none' | 'locked' | 'open';
  /**
   * Open the session, asking for the passphrase (`unlock.ts`). False means dismissed; a thrown error is
   * a failed pass. Never called without permission to prompt.
   */
  unlock: Unlock;
  /**
   * Run one engine pass. Called only with an open session.
   *
   * `rescan` reads every file rather than trusting the recorded `mtime`/`size` (issue #237) — the way
   * back when a timestamp lied, which a restore from backup or another sync tool can make it do.
   */
  runPass(opts: PassOptions): Promise<SyncReport>;
  /** The phase changed — the status bar and anything else that renders it. */
  setPhase(phase: SyncPhase): void;
  /** A line for the user, with an optional duration in milliseconds. */
  notify(message: string, durationMs?: number): void;
}

export interface SyncCoordinator {
  /** The manual path: unlock (prompting when locked), one pass, render. */
  run(opts?: PassOptions): Promise<void>;
  /**
   * A pass nobody asked for: runs only with an open session and nothing else in flight, prompts for
   * nothing, and says nothing unless something moved or needs a person.
   *
   * For a caller that loses nothing by being turned away: the vault settling after a local edit, which
   * does its own waiting (`local-changes.ts`), and a device signed out, which any running pass is
   * already finding out.
   */
  runIfIdle(): Promise<void>;
  /**
   * The server's side moved, or may have (`push.ts`): an unattended pass now, or as soon as whatever is
   * running lets go.
   *
   * **A pass already running does not count as the answer.** It reads the server's tree once, at its
   * start, and saves the cursor of that walk — so what arrived since is in neither, and a hint dropped
   * here waited for the next one or for a button (issue #529). However many arrive meanwhile, one pass
   * answers them all.
   */
  hint(): void;
  /** The plugin is unloading: a hint or a retry still waiting must not start a pass beside the next copy of it. */
  stop(): void;
  /**
   * An unattended pass, started now if one can be — and whether a pass is now running.
   *
   * For a caller that has to SAY something about it (#405): accepting an invitation used to promise a
   * sync that `runIfIdle` then declined to start. True when this started one, or when one is already
   * under way; false when the session is not open or another operation holds the gate.
   */
  soon(): boolean;
}

/** What a pass calls itself while it holds the gate — and how `soon` recognises one in flight. */
const A_SYNC = 'a sync';

/** How long after a pass that met a transient failure the next one starts; each one after it waits twice as long. */
export const RETRY_MS = 60_000;

/**
 * How many such passes in a row, which is about an hour of them.
 *
 * Bounded because a pass is not free to the server: a file sent in parts is sealed afresh each time, so
 * every attempt cut short leaves parts behind, and those count against the account for a day.
 */
export const RETRIES = 6;

export const openSyncCoordinator = (deps: SyncCoordinatorDeps): SyncCoordinator => {
  /**
   * One pass.
   *
   * **`attended` is the whole of "did a person ask for this"**, and everything that differs between a
   * press and a pass the plugin started for itself hangs off it: whether the passphrase may be asked
   * for, and whether an outcome nobody is waiting on is worth a notice. Named for the question rather
   * than for the prompt, because since #238 the unattended path is the common one — the vault settling
   * starts far more passes than a button ever did.
   */
  const pass = (attended: boolean, rescan = false): Promise<void> =>
    // The shared gate: a second call — manual or unattended — cannot slip past while the first
    // waits on the passphrase or the pass. It is the SAME gate the share and trash flows take, so a
    // pass never runs mid-departure and meets interior names with no key. Turned away, only a pass
    // somebody asked for says so.
    exclusively(
      deps.gate,
      A_SYNC,
      (notice) => {
        if (attended) deps.notify(notice, 8000);
      },
      () => passHoldingGate(attended, rescan),
    );

  /** The pass itself, run holding the gate; a failure ends in the `failed` phase and a notice, never a throw. */
  const passHoldingGate = async (attended: boolean, rescan: boolean): Promise<void> => {
    clearTimeout(retry);
    try {
      const state = deps.sessionState();
      if (state === 'none') {
        // **Only when somebody asked.** Unattended, this is the answer to a question nobody put: an
        // installed-but-unconnected vault would otherwise raise this notice a few seconds after every
        // edit, for ever, which is what automatic syncing turned a one-off sentence into (#238). The
        // ribbon and the status bar already say `not connected`, permanently and without interrupting.
        if (attended) deps.notify('SyncServer: not connected. Open the plugin settings first.');
        return;
      }
      if (state === 'locked') {
        // A background pass never asks for the passphrase, and says nothing either — the phase is
        // already `locked` on every surface that renders one, and repeating it as a notice on each
        // edit would be the same spam by another name. What a person needs to know is that the sync
        // is locked, which is on the ribbon; what they do about it is unlock, which starts a pass.
        if (!attended) return;
        if (!(await deps.unlock())) return; // dismissed
      }
      /**
       * The pass reports its own progress, and the phase carries it (#319).
       *
       * `startedAt` is taken here rather than in the engine because it is the moment the PERSON is
       * waiting from — the unlock prompt above can sit open for a minute, and a duration measured
       * from after it would say a pass was quick when the wait was not.
       *
       * Every update replaces the phase, so a surface that only re-reads on change still sees each
       * one. Nothing is throttled here: the engine calls this once per file, and a surface that
       * cannot afford that rate is the surface that should be throttling.
       */
      const startedAt = Date.now();
      deps.setPhase({ kind: 'syncing', progress: { done: 0, total: 0, startedAt } });
      const report = await deps.runPass({
        rescan,
        onProgress: ({ done, total }) => deps.setPhase({ kind: 'syncing', progress: { done, total, startedAt } }),
      });
      deps.setPhase({ kind: 'idle', at: Date.now(), report });
      render(report, attended);
      retryAfter(report.errors.some((failed) => failed.transient), attended);
    } catch (e) {
      const message = errorText(e);
      deps.setPhase({ kind: 'failed', message, at: Date.now() });
      tellStanding([message], 10000, attended);
      retryAfter(isTransient(e), attended);
    }
  };

  let retry: ReturnType<typeof setTimeout> | undefined;
  let retries = 0;

  /**
   * Follow a pass that met a transient failure with another (docs/04, issue #532). It goes the way of a
   * hint — unattended, and behind whatever is running — and a pass that starts first takes its place.
   */
  const retryAfter = (transient: boolean, attended: boolean): void => {
    // A press starts the count again: somebody is there, and asked for this to go through.
    if (!transient || attended) retries = 0;
    if (!transient || stopped || retries === RETRIES) return;
    // Counted when it fires, so passes brought by something else use none of them up: somebody typing
    // through a backup starts one after every pause, and the last edit still needs its retry.
    retry = setTimeout(() => {
      retries++;
      hint();
    }, RETRY_MS * 2 ** retries);
  };

  /** What `tellStanding` said last, to tell news from a repeat. */
  let standing = new Set<string>();

  /**
   * Say what may well still be true at the next pass: a file that keeps failing, a frozen account, a
   * server that refuses.
   *
   * An unattended pass says it once. Every connection brings a pass, and every return to the app
   * brings a connection, so the same file would otherwise interrupt the same person all day. A person
   * who pressed the button is told every time, and the state stays on the ribbon throughout.
   */
  const tellStanding = (lines: string[], durationMs: number | undefined, attended: boolean): void => {
    for (const line of lines) {
      if (attended || !standing.has(line)) deps.notify(`SyncServer: ${line}`, durationMs);
      standing.add(line);
    }
  };

  /**
   * The post-pass render: one line that says what happened, then each thing that needs a person named
   * individually — "3 failed" (or "3 conflicts") is not actionable by count.
   *
   * **A pass nobody asked for says nothing when nothing happened** (issue #238). Automatic syncing turns
   * one notice per press into one every time the vault settles, and "nothing changed" arriving all day
   * is how a person learns to dismiss the notices that matter. So the summary is skipped for an
   * unattended pass with an empty summary. Errors, conflicts, quarantines and account states are told
   * either way, though not over and over (`tellStanding`): those are the ones nothing else on screen
   * would say, and a conflict arriving unasked is allowed precisely because it is still announced
   * (D-124).
   */
  const render = (report: SyncReport, announce: boolean): void => {
    const parts = summary(report);
    // The "saw nothing" reading is the report module's `empty` mood, not a re-derived check.
    const head = parts.length ? parts.join(', ') : priority(report) === 'empty' ? 'vault looks empty' : 'nothing changed';
    const line = `${head} — ${report.scanned} local files seen.`;
    // Counts of what did not happen are as standing as what they count; counts of movement are news.
    const moved = categories(report).some((c) => c.kind !== 'failed' && c.kind !== 'unreadable');
    const counted = parts.length && !moved ? [line] : [];
    const errors = report.errors.slice(0, 5).map((e) => `${e.path} — ${e.message}`);
    const events = report.events.map(eventSentence);
    // What this pass no longer says is over, and is news again if it comes back.
    standing = new Set([...counted, ...errors, ...events].filter((said) => standing.has(said)));
    if (announce || moved) deps.notify(`SyncServer: ${line}`);
    else tellStanding(counted, undefined, announce);
    tellStanding(errors, 10000, announce);
    for (const c of report.conflicts.slice(0, 5)) {
      deps.notify(`SyncServer: conflict — ${c.path}\nyour copy: ${c.conflictPath}`, 15000);
    }
    for (const q of report.quarantined.slice(0, 5)) {
      deps.notify(`SyncServer: vault was reset elsewhere — ${q.from} was kept as ${q.to}`, 15000);
    }
    // Last, and held longest: these are the two things nothing else on any screen would tell
    // somebody who never opens the settings — that a share they are in is over, and that
    // their account has stopped accepting anything.
    tellStanding(events, 20000, announce);
  };

  let hinted = false;
  let stopped = false;
  const hint = (): void => {
    if (stopped) return;
    if (deps.gate.holding() !== undefined) hinted = true;
    else void pass(false);
  };
  const unwatch = deps.gate.watch((holding) => {
    if (holding !== undefined || !hinted) return;
    hinted = false;
    // Not in this tick: an operation may follow itself with a pass of its own the moment the gate is
    // free, as a reset does, and that one is the person's. Asked again, the hint waits behind it.
    setTimeout(hint, 0);
  });

  return {
    run: (opts) => pass(true, opts?.rescan ?? false),
    // Never a rescan: an unattended pass is the cheap path, and reading every file because something
    // arrived — or because somebody saved a note — is the opposite of what makes it cheap.
    runIfIdle: () => pass(false),
    hint,
    stop: () => {
      stopped = true;
      clearTimeout(retry);
      unwatch();
    },
    soon: () => {
      if (deps.sessionState() !== 'open') return false;
      const holding = deps.gate.holding();
      // `pass` takes the gate before its first await, so this call has started one by the time it returns.
      if (holding === undefined) void pass(false);
      return holding === undefined || holding === A_SYNC;
    },
  };
};
