import test from 'node:test';
import assert from 'node:assert/strict';
import { validateResource } from '../js/api.js';
import { CACHE_TTL_MS, LEGACY_CACHE_PREFIX } from '../js/storage/contracts.js';
import { createLegacyCache } from '../js/storage/legacy-cache.js';
import { createResourceCache } from '../js/storage/resource-cache.js';
import { createTeamStorage, TEAM_PREFIX } from '../js/storage/team-storage.js';

const time = CACHE_TTL_MS + 100;
const root = 'https://pokeapi.co/api/v2/';
const url = id => root + 'generation/' + id + '/?limit=1';
const key = resource => LEGACY_CACHE_PREFIX + resource;
const entry = (savedAt = time - 100, data = { name: 'generation' }) => JSON.stringify({ savedAt, data });
const sentinels = new Map([
  [TEAM_PREFIX + 'kept', 'original team bytes'],
  ['unrelated', 'keep'],
  ['dexpermuter:v2:' + url(1), 'future'],
  [key('https://POKEAPI.CO/api/v2/generation/1/'), 'noncanonical'],
  [key(root + 'generation/1/#fragment'), 'fragment'],
  [key('http://pokeapi.co/api/v2/generation/1/'), 'insecure'],
  [key('https://person@pokeapi.co/api/v2/generation/1/'), 'credentials'],
  [key('https://pokeapi.co/api/v1/generation/1/'), 'other API version'],
  [key('unexpected'), 'unknown suffix'],
]);

function fixture({ adapter, limits, extra, ...serviceOptions } = {}) {
  const values = new Map([...sentinels, ...(extra ?? [])]);
  const storage = {
    get length() { return values.size; },
    key: index => [...values.keys()][index] ?? null,
    getItem: key => values.get(key) ?? null,
    removeItem: key => values.delete(key),
    setItem: (key, value) => values.set(key, value),
  };
  const shared = { validateResource, now: () => time };
  const backend = adapter && { close: async () => {}, settled: async () => {}, ...adapter };
  const cache = createResourceCache({ ...shared, adapter: backend, ...limits });
  const service = createLegacyCache({
    ...shared, cache, getStorage: () => storage, yieldTask: async () => {}, ...serviceOptions,
  });
  return { values, storage, cache, ...service };
}

test('migration honors ownership, validates payloads, and yields in batches', async () => {
  let yields = 0;
  const valid = Array.from({ length: 17 }, (_, i) => [key(url(i)), entry()]);
  const { values, migrate, cache } = fixture({
    yieldTask: async () => { yields += 1; },
    extra: [...valid, [key(url(20)), '{'], [key(url(21)), entry(time - CACHE_TTL_MS)],
      [key(url(22)), entry(time + 1)], [key(root + 'pokemon/1/'), entry(time, {})]],
  });
  const sweep = migrate();
  assert.equal(migrate(), sweep);
  assert.equal(yields, 0);
  await sweep;
  assert.equal(yields, 2);
  assert.deepEqual(values, sentinels);
  assert.equal(cache.peek(url(0))?.expiresAt, time - 100 + CACHE_TTL_MS);
  await migrate();
  assert.deepEqual(values, sentinels);
});

test('the bridge warms memory synchronously without a duplicate transfer or early deletion', async () => {
  const release = Promise.withResolvers();
  let puts = 0;
  const { values, migrate, promote } = fixture({
    extra: [[key(url(1)), entry()]],
    adapter: { put: async record => {
      puts += 1;
      assert.equal(record.lastAccessed, record.savedAt);
      await release.promise;
      return { status: 'stored' };
    } },
  });
  assert.equal(promote(url(1)), null);
  const sweep = migrate();
  assert.equal(promote(url(1))?.data.name, 'generation');
  assert.equal(puts, 0);
  assert.equal(values.get(key(url(1))), entry());
  release.resolve();
  await sweep;
  assert.equal(puts, 1);
  assert.deepEqual(values, sentinels);
});

test('a rewrite and interruption leave the current legacy bytes available for a later sweep', async () => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const controller = new AbortController();
  const { storage, values, cache, migrate } = fixture({
    signal: controller.signal, extra: [[key(url(1)), entry()], [key(url(2)), entry()]],
    adapter: { put: async value => {
      if (value.url === url(2)) controller.abort();
      else {
        entered.resolve();
        await release.promise;
      }
      return { status: 'stored' };
    } },
  });
  const sweep = migrate();
  await entered.promise;
  const rewritten = entry(time, { name: 'rewritten' });
  storage.setItem(key(url(1)), rewritten);
  release.resolve();
  await sweep;
  assert.equal(values.get(key(url(1))), rewritten);
  assert.equal(values.get(key(url(2))), entry());
  await createLegacyCache({ cache, validateResource, now: () => time, getStorage: () => storage }).migrate();
  assert.deepEqual(values, sentinels);
});

test('a failed backend falls back to bounded reusable memory and keeps unadmitted keys', async () => {
  let attempts = 0;
  const { values, cache, migrate } = fixture({
    extra: [[key(url(1)), entry()], [key(url(2)), entry(time, { name: 'x'.repeat(5000) })]],
    limits: { maxBytes: 512 },
    adapter: { put: async () => { attempts += 1; throw new DOMException('Unavailable', 'SecurityError'); } },
  });
  await migrate();
  assert.equal(attempts, 1);
  assert.equal(values.has(key(url(1))), false);
  assert.equal(cache.peek(url(1))?.data.name, 'generation');
  assert.equal(values.has(key(url(2))), true);
  assert.equal(cache.peek(url(2)), null);
});

test('persistent budget rejection retains even a bridge-warmed key', async () => {
  const { values, migrate, promote } = fixture({
    extra: [[key(url(1)), entry()]],
    adapter: { put: async () => ({ status: 'skipped' }), get: async () => null },
  });
  const sweep = migrate();
  assert.ok(promote(url(1)));
  await sweep;
  assert.equal(values.get(key(url(1))), entry());
});

test('a conditional replacement that loses a race leaves the old key for an idempotent retry', async () => {
  const writes = [];
  const savedAt = time - 200;
  let stored = {
    url: url(1), data: { name: 'older' }, schemaVersion: 1, revision: 'older', savedAt,
    expiresAt: savedAt + CACHE_TTL_MS, lastAccessed: savedAt,
  };
  const { values, migrate } = fixture({
    extra: [[key(url(1)), entry()]],
    adapter: {
      put: async (record, { ifRevision }) => {
        writes.push(ifRevision);
        if (ifRevision === 'older') stored = { ...record, revision: 'racing', data: { name: 'racing' } };
        return { status: 'skipped' };
      },
      get: async () => stored,
    },
  });
  await migrate();
  assert.equal(values.get(key(url(1))), entry());
  await migrate();
  assert.deepEqual(writes, [null, 'older', null]);
  assert.equal(stored.data.name, 'racing');
  assert.deepEqual(values, sentinels);
});

for (const outcome of ['saved', 'conflict', 'still full']) {
  test(`quota recovery handles ${outcome} before a deferred transfer finishes`, async () => {
    const release = Promise.withResolvers();
    const target = TEAM_PREFIX + 'editing';
    const { values, storage, cache, recoverQuota } = fixture({
      extra: [[key(url(1)), entry()], [target, 'original']],
      adapter: { put: async () => { await release.promise; return { status: 'stored' }; } },
    });
    let attempts = 0;
    const setItem = storage.setItem;
    storage.setItem = (key, value) => {
      attempts += 1;
      if (values.has(LEGACY_CACHE_PREFIX + url(1)) || outcome === 'still full') {
        throw new DOMException('Full', 'QuotaExceededError');
      }
      setItem(key, value);
    };
    const teams = createTeamStorage({
      getStorage: () => storage,
      recoverLegacyQuota: () => {
        recoverQuota();
        if (outcome === 'conflict') values.set(target, 'remote');
      },
    });
    const { revision } = teams.read('editing');
    const save = () => teams.write('editing', 'edited', { expectedRevision: revision });
    try {
      if (outcome === 'saved') save();
      else assert.throws(save, { category: outcome === 'conflict' ? 'conflict' : 'quota' });
      assert.equal(attempts, outcome === 'conflict' ? 1 : 2);
      assert.equal(cache.peek(url(1))?.data.name, 'generation');
      assert.equal(values.get(target), { saved: 'edited', conflict: 'remote', 'still full': 'original' }[outcome]);
      values.delete(target);
      assert.deepEqual(values, sentinels);
    } finally {
      release.resolve();
      await cache.settled();
    }
  });
}

test('quota recovery queues a copy even if the bridge already warmed the record', async () => {
  const start = Promise.withResolvers();
  let puts = 0;
  const { values, cache, migrate, promote, recoverQuota } = fixture({
    yieldTask: () => start.promise,
    extra: [[key(url(1)), entry()]],
    adapter: { put: async () => { puts += 1; return { status: 'stored' }; } },
  });
  const sweep = migrate();
  assert.ok(promote(url(1)));
  recoverQuota();
  assert.equal(puts, 0);
  assert.deepEqual(values, sentinels);
  start.resolve();
  await sweep;
  await cache.settled();
  assert.equal(puts, 1);
});

test('recovery serializes writes independently of memory admission and settlement snapshots', { timeout: 2000 }, async () => {
  const started = [1, 2, 3].map(() => Promise.withResolvers());
  const release = [1, 2, 3].map(() => Promise.withResolvers());
  const writes = [];
  const { values, storage, cache, recoverQuota } = fixture({
    extra: [[key(url(1)), entry(time)], [key(url(2)), entry(time - 1)]],
    limits: { maxEntries: 1 },
    adapter: {
      put: async (record, { ifRevision }) => {
        assert.equal(ifRevision, null);
        const index = writes.length;
        writes.push(record.url);
        started[index].resolve();
        await release[index].promise;
        return { status: 'stored' };
      },
    },
  });
  let settled = false;
  try {
    recoverQuota();
    const snapshot = cache.settled().then(() => { settled = true; });
    assert.deepEqual(values, sentinels);
    assert.deepEqual(writes, []);
    assert.ok(cache.peek(url(1)));
    assert.equal(cache.peek(url(2)), null);

    await started[0].promise;
    storage.setItem(key(url(3)), entry(time - 2));
    recoverQuota();
    assert.deepEqual(writes, [url(1)]);
    release[0].resolve();

    await started[1].promise;
    assert.deepEqual(writes, [url(1), url(2)]);
    assert.equal(settled, false);
    release[1].resolve();

    await started[2].promise;
    await snapshot;
    assert.deepEqual(writes, [url(1), url(2), url(3)]);
    assert.deepEqual(values, sentinels);
  } finally {
    for (const waiter of release) waiter.resolve();
    await cache.close();
  }
});

for (const outcome of ['closed', 'superseded', 'backend failed']) {
  test(`recovery skips queued writes when ${outcome}`, { timeout: 2000 }, async () => {
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    const writes = [];
    const { cache, recoverQuota } = fixture({
      extra: [[key(url(1)), entry()], [key(url(2)), entry()]],
      adapter: {
        put: async record => {
          writes.push(record.url);
          if (record.url === url(1)) {
            started.resolve();
            await release.promise;
            if (outcome === 'backend failed') throw new DOMException('Unavailable', 'SecurityError');
          }
          return { status: 'stored' };
        },
        remove: async () => true,
      },
    });
    recoverQuota();
    await started.promise;
    if (outcome === 'superseded') await cache.remove(url(2));
    const completion = outcome === 'closed' ? cache.close() : cache.settled();
    release.resolve();
    await completion;
    assert.deepEqual(writes, [url(1)]);
    await cache.close();
  });
}
