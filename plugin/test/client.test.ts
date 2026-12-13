/**
 * `SyncClient` against a fake transport: the refresh-on-401 retry, its de-duplication under
 * concurrency, and the timeout. None of this needs a server — it is a property of the client
 * alone, which is the point of the transport seam.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ApiError, SyncClient } from '../src/api/client.js';
import { randomBytes } from '../src/crypto/bytes.js';
import { UnreachableError, type HttpRequest, type HttpResponse, type Transport } from '../src/api/transport.js';

const ok = (body: unknown, status = 200): HttpResponse => {
  const text = JSON.stringify(body);
  const bytes = new TextEncoder().encode(text);
  return { status, headers: {}, text: () => text, bytes };
};
const fail = (status: number, error: string): HttpResponse => ok({ error }, status);

describe('SyncClient says why a refresh failed, and keeps a token nothing was wrong with', () => {
  /** A client whose `/auth/refresh` answers whatever the test says, counting how often it was asked. */
  const refreshingAgainst = (answer: () => HttpResponse) => {
    const sent: unknown[] = [];
    const transport: Transport = async (req) => {
      if (!req.url.endsWith('/auth/refresh')) throw new Error(`unexpected request: ${req.url}`);
      sent.push(JSON.parse(String(req.body)));
      return answer();
    };
    const client = new SyncClient('http://x', transport);
    client.setRefreshToken('the-refresh-token');
    return { client, sent };
  };

  it('answers unavailable offline, and the same refresh token works once the network is back', async () => {
    let online = false;
    const { client, sent } = refreshingAgainst(() => {
      if (!online) throw new Error('getaddrinfo ENOTFOUND x');
      return ok({ access: 'new-access' });
    });

    assert.equal(await client.refreshToken(), 'unavailable');
    online = true;
    assert.equal(await client.refreshToken(), 'ok', 'the token was kept through the outage');
    assert.deepEqual(sent, [{ refresh: 'the-refresh-token' }, { refresh: 'the-refresh-token' }]);
    assert.equal(client.getAccessToken(), 'new-access');
  });

  it('answers unavailable when the server answers but not about the token', async () => {
    // A 503 during a backup or a database outage is a server that could not be asked.
    const { client, sent } = refreshingAgainst(() => (sent.length === 1 ? fail(503, 'backup_in_progress') : ok({ access: 'later' })));

    assert.equal(await client.refreshToken(), 'unavailable');
    assert.equal(await client.refreshToken(), 'ok');
  });

  it('reports what stopped the refresh, not the 401 it was curing, and refreshes on the next request', async () => {
    let online = false;
    let refreshes = 0;
    const transport: Transport = async (req) => {
      if (req.url.endsWith('/auth/refresh')) {
        refreshes++;
        if (!online) throw new Error('getaddrinfo ENOTFOUND x');
        return ok({ access: 'new-access' });
      }
      return req.headers?.['authorization'] === 'Bearer new-access'
        ? ok({ used: 1, quota: 2, frozen: false })
        : fail(401, 'unauthenticated');
    };
    const client = new SyncClient('http://x', transport);
    client.setAccessToken('expired');
    client.setRefreshToken('the-refresh-token');

    await assert.rejects(() => client.usage(), (e: unknown) => e instanceof UnreachableError, 'offline, said as offline');
    online = true;
    await client.usage();
    assert.equal(refreshes, 2, 'the kept token was spent on the second request');
  });

  it('answers spent on a 401, and lets that token go', async () => {
    const { client, sent } = refreshingAgainst(() => fail(401, 'invalid_refresh'));

    assert.equal(await client.refreshToken(), 'spent');
    assert.equal(await client.refreshToken(), 'spent', 'and keeps saying so');
    assert.equal(sent.length, 1, 'without asking the server again');
  });
});

describe('SyncClient refreshes an expired access token', () => {
  it('retries the original request once the refresh succeeds', async () => {
    const calls: string[] = [];
    const transport: Transport = async (req) => {
      calls.push(`${req.method} ${req.url}`);
      if (req.url.endsWith('/usage')) {
        // Expired on the first try, good on the second — the retry IS the assertion.
        return calls.filter((c) => c.endsWith('/usage')).length === 1 ? fail(401, 'unauthenticated') : ok({ used: 1, quota: 2, frozen: false });
      }
      if (req.url.endsWith('/auth/refresh')) return ok({ access: 'new-access' });
      throw new Error(`unexpected request: ${req.url}`);
    };

    const client = new SyncClient('http://x', transport);
    client.setAccessToken('stale-access');
    client.setRefreshToken('a-refresh-token');

    const usage = await client.usage();
    assert.deepEqual(usage, { used: 1, quota: 2, frozen: false });
    assert.deepEqual(calls, ['GET http://x/usage', 'POST http://x/auth/refresh', 'GET http://x/usage']);
  });

  it('sends exactly one /auth/refresh for several requests that 401 together', async () => {
    let refreshes = 0;
    let refreshed = false;
    const transport: Transport = async (req) => {
      if (req.url.endsWith('/auth/refresh')) {
        refreshes++;
        refreshed = true;
        return ok({ access: 'new-access' });
      }
      if (req.url.includes('/blobs/')) return refreshed ? ok({}) : fail(401, 'unauthenticated');
      throw new Error(`unexpected request: ${req.url}`);
    };

    const client = new SyncClient('http://x', transport);
    client.setAccessToken('stale-access');
    client.setRefreshToken('a-refresh-token');

    // Five concurrent calls that all meet the same expired token — the storm this exists for.
    await Promise.all(['a', 'b', 'c', 'd', 'e'].map((h) => client.hasBlob(h.repeat(64))));
    assert.equal(refreshes, 1, 'one shared refresh, not one per caller');
  });

  it('does not retry a 401 that refreshing cannot fix', async () => {
    // device_revoked: also 401, but /auth/refresh excludes a revoked device's token by the
    // same condition, so retrying it would only trade one failure for a less specific one.
    let refreshCalls = 0;
    const transport: Transport = async (req) => {
      if (req.url.endsWith('/auth/refresh')) {
        refreshCalls++;
        return fail(401, 'invalid_refresh');
      }
      return fail(401, 'device_revoked');
    };

    const client = new SyncClient('http://x', transport);
    client.setAccessToken('access');
    client.setRefreshToken('a-refresh-token');

    await assert.rejects(
      () => client.putBlob({ sha256: 'a'.repeat(64), bytes: new Uint8Array(1), keyId: 'k' }),
      (e: unknown) => e instanceof ApiError && e.code === 'device_revoked',
    );
    assert.equal(refreshCalls, 0, 'never tried a refresh error refreshing cannot fix');
  });

  it('stops retrying once the refresh token itself is spent', async () => {
    let refreshCalls = 0;
    const transport: Transport = async (req) => {
      if (req.url.endsWith('/auth/refresh')) {
        refreshCalls++;
        return fail(401, 'invalid_refresh');
      }
      return fail(401, 'unauthenticated');
    };

    const client = new SyncClient('http://x', transport);
    client.setAccessToken('stale');
    client.setRefreshToken('also-spent');

    await assert.rejects(() => client.usage());
    assert.equal(refreshCalls, 1, 'tried once, then gave up rather than looping');

    // And the second call after that does not even try — the refresh token was cleared.
    await assert.rejects(() => client.usage());
    assert.equal(refreshCalls, 1);
  });

  it('does not attempt a refresh with no refresh token to spend', async () => {
    let calls = 0;
    const transport: Transport = async () => {
      calls++;
      return fail(401, 'unauthenticated');
    };
    const client = new SyncClient('http://x', transport);
    client.setAccessToken('stale');
    // setRefreshToken never called.
    await assert.rejects(() => client.usage());
    assert.equal(calls, 1, 'one request, no retry attempted');
  });
});

describe('SyncClient bounds how long it waits', () => {
  it('gives up on a call that never answers', async () => {
    const hang: Transport = () => new Promise(() => {});
    // The real default lives in transport.ts and is not what is under test here — only that
    // SOME bound applies and a hung transport cannot wedge the caller forever.
    const client = new SyncClient('http://x', hang, 20);
    await assert.rejects(client.health(), /timed out/i);
  });
});

describe('a server that cannot be reached says so (#440)', () => {
  it('names the server and the likely cause, and keeps the platform’s own word for it', async () => {
    const offline: Transport = async () => {
      throw new Error('net::ERR_NAME_NOT_RESOLVED');
    };
    const client = new SyncClient('http://sync.example:8287', offline);
    const e = await client.health().catch((x: unknown) => x);
    assert.ok(e instanceof UnreachableError);
    assert.equal(
      e.message,
      'the server at http://sync.example:8287 cannot be reached — no network, or the server is not running (net::ERR_NAME_NOT_RESOLVED)',
    );
  });

  it('counts a wait that ran out as the same thing', async () => {
    const client = new SyncClient('http://x', () => new Promise(() => {}), 20);
    await assert.rejects(client.health(), (e: unknown) => e instanceof UnreachableError && /timed out/.test(e.message));
  });

  it('is not a refusal: a server that answered with a status is still an ApiError', async () => {
    const client = new SyncClient('http://x', async () => fail(503, 'bootstrap_pending'));
    await assert.rejects(client.health(), (e: unknown) => e instanceof ApiError);
  });
});

/**
 * The batched lookups, and the request line they have to fit inside (issue #230).
 *
 * The defect this suite exists for was not subtle and no suite had an opinion about it: `dedupLookup`
 * put every tag of every scanned file into one query string, so a vault of a few hundred notes met
 * `431 Request Header Fields Too Large` on its first sync and could never sync again. It was found by
 * connecting a real vault, which is the only place the threshold lives — a fixture vault is small.
 *
 * So the assertions are about **bytes**, not about a count. A count would pass a rewrite that kept the
 * batch size and doubled the identifier length.
 */
describe('the batched lookups fit inside a request line', () => {
  const hex = (n: number): string[] =>
    Array.from({ length: n }, (_, i) => i.toString(16).padStart(64, '0'));

  it('splits a dedup lookup into requests a proxy will carry, and merges the answers', async () => {
    const urls: string[] = [];
    const transport: Transport = async (req) => {
      urls.push(req.url);
      const asked = new URL(req.url).searchParams.get('tags')!.split(',');
      // Every tag answers with itself, so a dropped or duplicated batch is visible in the result.
      return ok({ matches: asked.map((t) => ({ content_tag: t, sha256: t })) });
    };
    const client = new SyncClient('http://x', transport);
    client.setAccessToken('a');

    const tags = hex(250);
    const found = await client.dedupLookup('v1', tags);

    assert.ok(urls.length > 1, `250 items cannot be one request: ${urls.length}`);
    for (const u of urls) {
      assert.ok(u.length < 4096, `a request line of ${u.length} bytes is past what a proxy will carry`);
    }
    assert.equal(found.size, 250, 'every batch was asked for, and every answer kept');
    assert.equal(found.get(tags[7]!), tags[7]!, 'and the merge is by tag, not by position');
  });

  it('splits a blob-keys lookup the same way, keeping every envelope', async () => {
    const urls: string[] = [];
    const transport: Transport = async (req) => {
      urls.push(req.url);
      const asked = new URL(req.url).searchParams.get('sha256')!.split(',');
      return ok({ keys: asked.map((a) => ({ sha256: a, scope_id: 's', wrapped_key: a })) });
    };
    const client = new SyncClient('http://x', transport);
    client.setAccessToken('a');

    const addresses = hex(130);
    const keys = await client.blobKeys('v1', addresses);

    assert.ok(urls.length > 1, `130 items cannot be one request: ${urls.length}`);
    for (const u of urls) assert.ok(u.length < 4096, `${u.length} bytes is too long a request line`);
    assert.equal(keys.size, 130);
    assert.deepEqual(keys.get(addresses[129]!), [{ scopeId: 's', wrappedKey: addresses[129]! }]);
  });

  it('sends the batches at once rather than one after another, bounded (issue #250)', async () => {
    // The measurement that produced this: 508 files, nine batches, nine sequential round trips — about
    // ninety milliseconds against thirty for the whole server tree, on a pass that found nothing. The
    // waiting was the longest thing in it.
    //
    // Bounded, and the bound is asserted: an unattended pass runs every time the vault settles (#238),
    // and answering that by opening a connection per batch to somebody's NAS moves the cost rather than
    // removing it.
    let inFlight = 0;
    let peak = 0;
    const release: (() => void)[] = [];
    const transport: Transport = async (req) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      // Held open until every worker that can start has started, so `peak` measures what the pool
      // allows rather than how fast the fake answers.
      await new Promise<void>((r) => release.push(r));
      inFlight--;
      const asked = new URL(req.url).searchParams.get('tags')!.split(',');
      return ok({ matches: asked.map((t) => ({ content_tag: t, sha256: t })) });
    };
    const client = new SyncClient('http://x', transport);
    client.setAccessToken('a');

    const tags = hex(540); // nine batches of sixty
    const pending = client.dedupLookup('v1', tags);

    // Let the pool fill, then answer everything.
    await new Promise((r) => setTimeout(r, 0));
    while (release.length) {
      release.splice(0).forEach((r) => r());
      await new Promise((r) => setTimeout(r, 0));
    }
    const found = await pending;

    assert.ok(peak > 1, `the batches queued one behind another: peak ${peak}`);
    assert.ok(peak <= 6, `too many at once for a home server: peak ${peak}`);
    assert.equal(found.size, 540, 'and every answer is kept, whatever order they arrived in');
  });

  it('asks nothing at all when there is nothing to look up', async () => {
    // The empty case used to be an early return beside the request; it is now a property of the
    // batching, and a loop that ran once on an empty list would send `tags=` and be refused.
    const urls: string[] = [];
    const transport: Transport = async (req) => {
      urls.push(req.url);
      return ok({ matches: [], keys: [] });
    };
    const client = new SyncClient('http://x', transport);
    client.setAccessToken('a');

    assert.equal((await client.dedupLookup('v1', [])).size, 0);
    assert.equal((await client.blobKeys('v1', [])).size, 0);
    assert.deepEqual(urls, [], 'no request was made');
  });
});

describe('SyncClient keeps a pairing waiting through a backup', () => {
  const claimingAgainst = (answer: HttpResponse) =>
    new SyncClient('http://x', async (req) => {
      if (!req.url.endsWith('/claim')) throw new Error(`unexpected request: ${req.url}`);
      return answer;
    });
  const body = { pairing_secret: 'code', name: 'phone', platform: 'android' };

  it('reads backup_in_progress on a claim as not yet, like not_approved', async () => {
    assert.equal(await claimingAgainst(fail(503, 'backup_in_progress')).claimPairing('p', body), undefined);
    assert.equal(await claimingAgainst(fail(409, 'not_approved')).claimPairing('p', body), undefined);
  });

  it('still gives a pairing up on a refusal that is final', async () => {
    await assert.rejects(
      () => claimingAgainst(fail(409, 'already_settled')).claimPairing('p', body),
      (e: unknown) => e instanceof ApiError && e.code === 'already_settled',
    );
  });
});

describe('SyncClient never asks for a whole file at once (issue #549)', () => {
  const PART = 512;
  const ADDRESS = 'a'.repeat(64);

  const binary = (status: number, bytes: Uint8Array, contentRange?: string): HttpResponse => ({
    status,
    headers: contentRange === undefined ? {} : { 'content-range': contentRange },
    text: () => '',
    bytes,
  });

  /** A server holding one blob, answering `Range` the way the real one does, or as `answer` says instead. */
  const holding = (
    blob: Uint8Array,
    { answer, partBytes }: { answer?: (n: number) => HttpResponse | undefined; partBytes?: number | undefined } = {},
  ) => {
    const sizes: number[] = [];
    let asked = 0;
    const transport: Transport = async (req) => {
      const instead = answer?.(++asked);
      if (instead) return instead;
      const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(req.headers['range'] ?? '') ?? assert.fail('asked for everything');
      const bytes = blob.slice(Number(from), Number(to) + 1);
      sizes.push(bytes.length);
      return binary(206, bytes, `bytes ${from}-${Number(from) + bytes.length - 1}/${blob.length}`);
    };
    return { client: new SyncClient('http://x', transport, undefined, partBytes), sizes, asked: () => asked };
  };

  it('puts a large one together from parts, none of them over 8 MB', async () => {
    // The real part size, once: that number is what keeps a phone's heap out of it.
    const part = 8 * 1024 * 1024;
    const blob = randomBytes(2 * part + 5);
    const { client, sizes } = holding(blob);

    const back = await client.getBlob(ADDRESS);

    assert.ok(back && Buffer.from(back).equals(blob), 'the same bytes, in the same order');
    assert.deepEqual(sizes, [part, part, 5]);
  });

  it('asks once for a file of up to exactly one part', async () => {
    for (const size of [1, PART]) {
      const { client, sizes } = holding(randomBytes(size), { partBytes: PART });
      assert.equal((await client.getBlob(ADDRESS))?.length, size);
      assert.deepEqual(sizes, [size]);
    }
  });

  it('takes the whole file from something in between that drops Range', async () => {
    const blob = randomBytes(3 * PART);
    const { client, asked } = holding(blob, { partBytes: PART, answer: () => binary(200, blob) });
    assert.deepEqual(await client.getBlob(ADDRESS), blob);
    assert.equal(asked(), 1);
  });

  it('answers as for any blob it no longer holds when the reference goes between two parts', async () => {
    const { client } = holding(randomBytes(PART + 1), {
      partBytes: PART,
      answer: (n) => (n === 2 ? fail(404, 'not_found') : undefined),
    });
    assert.equal(await client.getBlob(ADDRESS), undefined);
  });

  it('refuses a part that is not the one it asked for, rather than putting it in the file', async () => {
    const asIfRight = `bytes ${PART}-${PART}/${PART + 1}`;
    const wrong: [what: string, second: HttpResponse, said: string][] = [
      ['the first part again', binary(206, randomBytes(PART), `bytes 0-${PART - 1}/${PART + 1}`), `got ${PART} bytes marked "bytes 0-`],
      ['another length', binary(206, randomBytes(1), `bytes ${PART}-${PART}/${PART + 2}`), `/${PART + 2}"`],
      ['more than is left', binary(206, randomBytes(2), asIfRight), 'got 2 bytes'],
      ['nothing at all', binary(206, new Uint8Array(0), asIfRight), 'got 0 bytes'],
      ['no word on where it belongs', binary(206, randomBytes(1)), 'with no Content-Range'],
    ];
    for (const [what, second, said] of wrong) {
      const { client, asked } = holding(randomBytes(PART + 1), {
        partBytes: PART,
        answer: (n) => (n === 2 ? second : undefined),
      });
      await assert.rejects(
        client.getBlob(ADDRESS),
        (e: Error) => e.message.includes(`asked from byte ${PART} of ${PART + 1}`) && e.message.includes(said),
        what,
      );
      assert.equal(asked(), 2, `${what}: and it does not go on asking`);
    }
  });
});
