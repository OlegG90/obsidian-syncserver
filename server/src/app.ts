import fastifyJwt from '@fastify/jwt';
import Fastify, { errorCodes, type FastifyError, type FastifyInstance } from 'fastify';
import type { HealthResponse } from '@syncserver/shared';
import { schemaVersion } from './schema.js';
import { registerProblemRecorder } from './sync-problems.js';
import { registerAuthRoutes } from './auth/routes.js';
import { inProcessAttemptLimiter, type AttemptLimiter } from './auth/attempts.js';
import { registerBlobRoutes } from './blobs/routes.js';
import { inProcessRateLimiter } from './blobs/rate.js';
import { openStore } from './blobs/store.js';
import { BlobService } from './blobs/service.js';
import { registerDeltaRoutes } from './delta/routes.js';
import { registerVaultRoutes } from './vaults/routes.js';
import { registerHistoryRoutes } from './history/routes.js';
import { registerNodeRoutes } from './nodes/routes.js';
import { registerPairingRoutes } from './pairing/routes.js';
import { registerShareRoutes } from './shares/routes.js';
import { registerAdminRoutes } from './admin/routes.js';
import { registerConsoleRoutes, CONSOLE_PATHS } from './console.js';
import { backupInProgress, type Legs } from './backup.js';
import { backupWrittenDown } from './interlock.js';
import { legsFor, serverVersionLine } from './backup-legs.js';
import { checkRestoreState, restoreHalted } from './restore.js';
import { registerEventsRoutes } from './events-route.js';
import type { EventsHub } from './events.js';
import { hasActiveAdministrator, registerBootstrapGuard } from './bootstrap.js';
import type { Config } from './config.js';
import type { Db } from './db.js';
import { SERVER_VERSION } from './version.js';

/**
 * Seams a test may replace. Nothing here changes behaviour by default — each is a thing a
 * suite otherwise has to wait for in real time, or share unwillingly with its neighbours.
 */
export interface AppDeps {
  events?: EventsHub;
  /**
   * The recovery attempt limiter. Counted per login **and per source**, and every injected
   * request arrives from the same address — so one suite's deliberate failures would lock
   * out the next suite's honest ones unless it can bring its own.
   */
  attempts?: AttemptLimiter;
  /**
   * How the server stops itself once a restore has been asked for (D-92).
   *
   * Here only so a test can exercise that route: the real one is `process.exit`, and a test without a
   * seam would end the run rather than assert anything.
   */
  stop?(): void;
  /**
   * The legs a console-started backup runs. A test that drives `POST /admin/backups` over HTTP
   * would otherwise dump the development database and copy a real store to answer one `202`.
   */
  backupLegs?(runDir: string): Legs;
}

declare module 'fastify' {
  interface FastifyContextConfig {
    /**
     * This route writes sessions and nothing a backup copies as content, so the backup window lets
     * it through (D-142). docs/08 names the routes that carry it.
     */
    writesOnlySessions?: boolean;
    /**
     * This route has its own answer for "a backup is running", so the window leaves the request
     * to it. Starting a backup is the one: the window's 503 says "try the write again shortly",
     * which is the wrong advice for a second backup, and the code would arrive under two statuses.
     */
    answersTheWindowItself?: boolean;
    /**
     * This route reads or removes copies, or stops the server to restore one, so once the window is
     * shut it still waits for the run in progress to be written down (issue #536). Content does not.
     */
    worksOnCopies?: boolean;
  }
}

/** What Fastify can refuse while it reads a body, before any schema or route sees it. */
const BODY_REFUSALS: Record<string, { status: number; error: string }> = {
  FST_ERR_CTP_INVALID_JSON_BODY: { status: 400, error: 'invalid_request' },
  FST_ERR_CTP_EMPTY_JSON_BODY: { status: 400, error: 'invalid_request' },
  FST_ERR_CTP_INVALID_MEDIA_TYPE: { status: 415, error: 'unsupported_media_type' },
  FST_ERR_CTP_BODY_TOO_LARGE: { status: 413, error: 'body_too_large' },
};

export const buildApp = async (db: Db, cfg: Config, deps: EventsHub | AppDeps = {}): Promise<FastifyInstance> => {
  // The events hub used to be the only seam and was passed positionally; both shapes are
  // accepted so every existing caller keeps working.
  const { events, attempts, stop, backupLegs } =
    'subscribe' in deps ? { events: deps as EventsHub, attempts: undefined, stop: undefined, backupLegs: undefined } : deps;
  const app = Fastify({
    logger: false,
    // A body is checked against its route's schema (`http-schema.ts`, issue #468), and checked as sent:
    // Ajv's defaults would turn `"3"` into `3` and quietly drop what a schema does not list, so a client
    // sending the wrong type would be answered as if it had sent the right one.
    ajv: { customOptions: { coerceTypes: false, removeAdditional: false } },
  });

  // A body refused at the boundary is answered the way every other refusal here is — a code, and the
  // sentence that says what was wrong (`body/size must be integer`) — rather than in Fastify's own
  // shape, whose `error` is a status phrase a client would read as a code. That covers the schema and
  // the three refusals that come before it, while the body is still being read. Everything else keeps
  // Fastify's answer.
  app.setErrorHandler((error: FastifyError, _req, reply) => {
    if (error.validation) return reply.code(400).send({ error: 'invalid_request', detail: error.message });
    const reading = BODY_REFUSALS[error.code];
    if (reading) return reply.code(reading.status).send({ error: reading.error, detail: error.message });
    return reply.send(error);
  });

  // **No bytes is no body, whatever media type was declared.** A phone emptying the trash got `415`:
  // Obsidian's `requestUrl` on Android can declare a type on a `DELETE` that carries nothing, and Fastify
  // judges the type before it looks for a body. The client cannot take back a header it never set, so the
  // server asks the question that matters. A body that is there and is not JSON is still refused.
  app.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, payload, done) => {
    if (payload.length === 0) return done(null, undefined);
    done(new errorCodes.FST_ERR_CTP_INVALID_MEDIA_TYPE());
  });

  // The database, where a guard can reach it. `requireAuth` has to ask whether the caller's device is
  // still allowed (#373), and it is bound to routes by name in fifty-odd places — so it takes the
  // connection from the instance rather than from a signature every one of those would have to change.
  app.decorate('db', db);

  await app.register(fastifyJwt, { secret: cfg.serverSecret });
  await app.register(import('@fastify/websocket'));

  // Answers whether this process can do its job, which means asking PostgreSQL — a
  // server that is listening but cannot reach the database is not healthy, and a port
  // check would call it so.
  // It also reports the release (D-111). This is the only endpoint that does, and the
  // only one that can: it is open before authentication and before an administrator
  // exists, which is precisely when a client has to decide whether it can talk to this
  // server at all. The version is reported on the unhealthy path too — it is a fact about
  // the process, not about the database, and a mismatch is likeliest to be diagnosed at a
  // moment when something else is already wrong.
  app.get('/health', async (_req, reply) => {
    try {
      await db.query('SELECT 1');
    } catch {
      return reply.code(503).send({ status: 'database_unreachable', version: SERVER_VERSION });
    }
    return {
      status: 'ok',
      bootstrap_pending: !(await hasActiveAdministrator(db)),
      version: SERVER_VERSION,
      // Which migration the database is at (#354): after an upgrade, the one number that says
      // the start brought it forward.
      schema: await schemaVersion(db),
    } satisfies HealthResponse;
  });

  // Every hook first, then every route. A hook added to the app guards all of its routes wherever it
  // is added (issue #467), so this layout is for the reader: what turns a request away is all here,
  // in the order it is asked. The bootstrap guard goes first (`bootstrap.ts`); then the halt after
  // an unconfirmed restore; then the backup window. The problem recorder is an `onSend`
  // (`sync-problems.ts`), so its place among them does not matter.
  registerProblemRecorder(app, db);
  registerBootstrapGuard(app, db);

  // The halt after an unconfirmed restore (docs/11). The database is behind the state
  // file, so a restore was made or begun and nobody confirmed it — and the silent divergence the
  // epoch exists to prevent would otherwise begin. Everything except the health check, the
  // console (which carries the confirm screen) and the restore endpoints answers
  // `restore_pending`, so the one way out stays reachable.
  //
  // Established here and held, not asked per request (D-87). It was a database round-trip plus
  // a `readFile` on every call, to learn something that changes once — and could not have
  // changed in between, since a restore replaces the database under a STOPPED server. The
  // check belongs to this function rather than to the boot script because an app carrying the
  // hook is the app that has to know whether it is halted; left to a caller, the default is
  // "fine" and the halt is one forgotten line away from never happening.
  await checkRestoreState(db, cfg.restoreStateFile);
  // `/auth/bootstrap` too: a server whose first restore failed has no administrator yet, and confirming
  // needs one. It answers only while there is none, so it opens nothing on any other server.
  const RESTORE_OPEN = new Set(['/health', '/auth/bootstrap', '/auth/console', '/admin/restore', '/admin/restore/confirm', ...CONSOLE_PATHS]);
  app.addHook('onRequest', async (req, reply) => {
    const path = req.url.split('?')[0] ?? '';
    if (RESTORE_OPEN.has(path)) return;
    if (!restoreHalted()) return;
    return reply.code(503).send({
      error: 'restore_pending',
      message:
        'A backup was restored here, or a restore was started and failed, and nobody has confirmed it. ' +
        'Open the console and confirm it, or investigate.',
    });
  });

  // The refusal window (D-114). One hook rather than a check in every write path: what the
  // window turns away is *new* requests, and this is the one place all of them pass. It is
  // deliberately not a freeze — a request already inside a handler goes on to commit, which
  // is exactly why a backup dumps the database before it copies the blobs.
  //
  // A route that writes only sessions says so and passes (D-142): turning a token refresh away
  // stopped a device from READING for the length of a backup, and a sign-in away kept the
  // operator out of the console that would have said why.
  app.addHook('onRequest', async (req, reply) => {
    if (req.method === 'GET' || req.method === 'HEAD') return;
    // `?.`: a request that matched no route is answered by the not-found handler, whose options
    // are Fastify's to shape rather than this file's.
    const route = req.routeOptions.config;
    // Waited for rather than refused: the list already says the run is done. And asked before the
    // window, because another backup may have opened one by the time the wait is over.
    if (route?.worksOnCopies && !backupInProgress()) await backupWrittenDown();
    if (!backupInProgress()) return;
    if (route?.writesOnlySessions || route?.answersTheWindowItself) return;
    return reply.code(503).send({
      error: 'backup_in_progress',
      message: 'This server is being backed up. Reads are unaffected; try the write again shortly.',
    });
  });

  registerAuthRoutes(app, db, cfg, attempts ?? inProcessAttemptLimiter());
  registerPairingRoutes(app, db, cfg);
  const blobStore = openStore(cfg.blobStorePath);
  const blobService = new BlobService(db, blobStore, inProcessRateLimiter(cfg.limits.uploadBytesPerMinute), cfg.limits);
  registerBlobRoutes(app, db, blobStore, blobService);
  registerNodeRoutes(app, db);
  registerHistoryRoutes(app, db);
  registerVaultRoutes(app, db);
  registerShareRoutes(app, db, cfg);
  registerDeltaRoutes(app, db, cfg);

  // The PostgreSQL major a backup's dump must match (docs/10). Read through the one reader
  // that owns the fact, so this and `index.ts` cannot ask separately and disagree (D-89).
  const versionLine = await serverVersionLine(db);
  registerAdminRoutes(app, db, {
    restoreStateFile: cfg.restoreStateFile,
    ...(stop ? { stop } : {}),
    destination: cfg.backup.destination,
    // The legs are built per run, so each backup lands in its own subdirectory and two runs
    // never write into each other. The server's PostgreSQL version is read once, here, and
    // carried into every run's `assertReady` — which `runBackup` calls before the lock, the
    // row and the window, so a dump whose major disagrees is refused with none of them taken
    // (docs/10, issue #73). The blobs come from the live store, which the configuration names once
    // (issue #219) rather than twice.
    makeLegs: backupLegs ?? legsFor(cfg, versionLine),
  }, { accessTokenTtlSeconds: cfg.accessTokenTtlSeconds });
  await registerConsoleRoutes(app);

  if (events) registerEventsRoutes(app, events);

  return app;
};
