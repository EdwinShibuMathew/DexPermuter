import test from 'node:test';
import assert from 'node:assert/strict';
import { createResourceCache } from '../js/storage/resource-cache.js';
import { estimateRecordBytes } from '../js/storage/contracts.js';

const TTL = 604800000;
const url = id => `https://pokeapi.co/api/v2/pokemon/${id}/`;

function record(id, overrides = {}) {
  const value = {
    url: url(id), data: { name: 'pokémon' }, schemaVersion: 1, revision: `initial-${id}`,
    savedAt: 100, expiresAt: 100 + TTL, lastAccessed: 100, ...overrides,
  };
  return { ...value, estimatedBytes: estimateRecordBytes(value) };
}

function fixture(options = {}) {
  let time = 100;
  const cache = createResourceCache({
    now: () => time,
    validateResource: (_, data) => typeof data.name === 'string',
    ...options,
  });
  return { cache, setTime: value => { time = value; } };
}

function adapter(overrides = {}) {
  return {
    get: async () => null,
    put: async () => ({ status: 'stored' }),
    remove: async () => false,
    settled: async () => {},
    close: async () => {},
    ...overrides,
  };
}

test('reads respect the exact TTL and a clock rollback without extending expiry', async () => {
  const { cache, setTime } = fixture();
  await cache.put(record(1));
  setTime(100 + TTL - 1);
  assert.equal(cache.peek(url(1)).lastAccessed, 100 + TTL - 1);
  assert.equal(cache.peek(url(1)).expiresAt, 100 + TTL);
  setTime(100 + TTL);
  assert.equal(cache.peek(url(1)), null);

  setTime(100);
  await cache.put(record(2));
  setTime(99);
  assert.equal(cache.peek(url(2)), null);
  assert.deepEqual(await cache.put(record(3)), { status: 'skipped' });
});

test('rejects invalid URLs, schema, times, revisions and payloads before admission', async () => {
  const events = [];
  const { cache } = fixture({ onDiagnostic: event => events.push(event) });
  for (const invalid of [
    { url: url(1) + '#' }, { url: 'https://other.invalid/api/v2/pokemon/1/' },
    { schemaVersion: 2 }, { savedAt: 101 }, { expiresAt: 100 + TTL + 1 },
    { revision: '' }, { lastAccessed: 101 }, { data: { name: 1 } }, { data: [] },
  ]) {
    assert.deepEqual(await cache.put(record(1, invalid)), { status: 'skipped' });
  }
  assert.equal(cache.peek(url(1)), null);
  assert.ok(events.every(event => event.category === 'invalid-data' && event.backend === 'memory'));
});

test('recomputes UTF-8 bytes and subtracts replacement size before capacity eviction', async () => {
  const large = record(1, { data: { name: '⚡'.repeat(130) } });
  const small = record(2);
  const added = record(3);
  const { cache } = fixture({ maxBytes: large.estimatedBytes + small.estimatedBytes });
  await cache.put({ ...large, estimatedBytes: 1 });
  await cache.put(small);
  assert.equal(cache.peek(url(1)).estimatedBytes, large.estimatedBytes);
  await cache.put(record(1, { revision: 'replacement' }));
  await cache.put(added);
  assert.equal(cache.peek(url(1)).revision, 'replacement');
  assert.ok(cache.peek(url(2)));
  assert.ok(cache.peek(url(3)));
});

test('prunes expired records first, then evicts by recency and URL on ties', async () => {
  const { cache, setTime } = fixture({ maxEntries: 2 });
  await cache.put(record(2));
  await cache.put(record(1));
  await cache.put(record(3));
  assert.equal(cache.peek(url(1)), null);

  setTime(101);
  assert.ok(cache.peek(url(2)));
  await cache.put(record(4, { lastAccessed: 101 }));
  assert.equal(cache.peek(url(3)), null);

  setTime(100 + TTL);
  await cache.put(record(5, { savedAt: 100 + TTL, expiresAt: 100 + 2 * TTL, lastAccessed: 100 + TTL }));
  assert.equal(cache.peek(url(2)), null);
  assert.ok(cache.peek(url(5)));
});

test('default reusable memory enforces both its entry and byte limits', async () => {
  const { cache } = fixture();
  for (let id = 1000; id <= 1256; id += 1) await cache.put(record(id));
  assert.equal(cache.peek(url(1000)), null);
  assert.ok(cache.peek(url(1001)));
  const oversized = record(2, { data: { name: 'x'.repeat(8 * 1024 * 1024) } });
  assert.deepEqual(await cache.put(oversized), { status: 'skipped' });
  assert.equal(cache.peek(url(2)), null);
});

test('overlapping leases keep evicted and newly fetched oversized data until final release', async () => {
  const { cache } = fixture({ maxEntries: 1, maxBytes: 500 });
  await cache.put(record(1));
  const first = cache.retain([url(1), url(2), url(2)]);
  const second = cache.retain([url(2)]);
  await cache.put(record(3));
  const oversized = record(2, { data: { name: 'a'.repeat(600) } });
  assert.deepEqual(await cache.put(oversized), { status: 'skipped' });
  assert.ok(cache.peek(url(1)));
  assert.equal(cache.peek(url(2)).data.name, oversized.data.name);
  assert.ok(cache.peek(url(3)));
  cache.release(first);
  cache.release(first);
  cache.release({});
  assert.equal(cache.peek(url(1)), null);
  assert.ok(cache.peek(url(2)));
  cache.release(second);
  assert.equal(cache.peek(url(2)), null);
  assert.ok(cache.peek(url(3)));
});

test('retention cannot extend freshness and a persistent hit can exceed memory capacity', async () => {
  const value = record(1);
  const { cache, setTime } = fixture({ maxBytes: 0, adapter: adapter({ get: async () => value }) });
  assert.equal((await cache.get(value.url)).revision, value.revision);
  assert.equal(cache.peek(value.url), null);
  const lease = cache.retain([value.url]);
  await cache.get(value.url);
  assert.ok(cache.peek(value.url));
  setTime(100 + TTL);
  assert.equal(cache.peek(value.url), null);
  cache.release(lease);
});

test('publishes ordinary writes synchronously and reports stored only on commit', async () => {
  const commit = Promise.withResolvers();
  const values = [];
  const { cache } = fixture({ adapter: adapter({ put: value => {
    values.push(value);
    return commit.promise;
  } }) });
  const write = cache.put(record(1));
  assert.equal(cache.peek(url(1)).revision, 'initial-1');
  assert.equal(values[0].revision, 'initial-1');
  let completed = false;
  void write.then(() => { completed = true; });
  await Promise.resolve();
  assert.equal(completed, false);
  commit.resolve({ status: 'stored' });
  assert.deepEqual(await write, { status: 'stored' });
});

test('conditional mutations honor local revisions and an adapter verdict', async () => {
  const commit = Promise.withResolvers();
  const calls = [];
  const { cache } = fixture({ adapter: adapter({
    put: (value, { ifRevision }) => {
      calls.push(ifRevision);
      return value.revision === 'replacement' ? commit.promise : Promise.resolve({ status: 'stored' });
    },
    remove: async (_, { ifRevision }) => ifRevision === 'replacement',
  }) });
  await cache.put(record(1), { ifRevision: null });
  assert.deepEqual(await cache.put(record(1), { ifRevision: null }), { status: 'skipped' });
  assert.equal(await cache.remove(url(1), { ifRevision: 'stale' }), false);
  const replacement = cache.put(record(1, { revision: 'replacement' }), { ifRevision: 'initial-1' });
  assert.equal(cache.peek(url(1)).revision, 'initial-1');
  commit.resolve({ status: 'stored' });
  assert.deepEqual(await replacement, { status: 'stored' });
  assert.deepEqual(calls, [null, 'initial-1']);
  assert.ok(await cache.remove(url(1), { ifRevision: 'replacement' }));
  assert.equal(cache.peek(url(1)), null);
});

test('backend rejection of a cold conditional insert does not publish stale memory', async () => {
  const { cache } = fixture({ adapter: adapter({ put: async () => ({ status: 'skipped' }) }) });
  assert.deepEqual(await cache.put(record(1), { ifRevision: null }), { status: 'skipped' });
  assert.equal(cache.peek(url(1)), null);
});

test('a late conditional commit cannot replace newer memory', async () => {
  const commit = Promise.withResolvers();
  const { cache } = fixture({ adapter: adapter({
    put: (_, { ifRevision }) => ifRevision === null ? commit.promise : Promise.resolve({ status: 'stored' }),
  }) });
  const older = cache.put(record(1), { ifRevision: null });
  await cache.put(record(1, { revision: 'newer' }));
  commit.resolve({ status: 'stored' });
  assert.deepEqual(await older, { status: 'stored' });
  assert.equal(cache.peek(url(1)).revision, 'newer');
});

test('a failed conditional backend write falls back to the current memory revision', async () => {
  let writes = 0;
  const events = [];
  const { cache } = fixture({
    onDiagnostic: event => events.push(event),
    adapter: adapter({ put: async (_, { ifRevision }) => {
      writes += 1;
      if (ifRevision !== undefined) throw new DOMException('private text', 'SecurityError');
      return { status: 'stored' };
    } }),
  });
  await cache.put(record(1));
  const options = { ifRevision: 'initial-1' };
  assert.deepEqual(await cache.put(record(1, { revision: 'replacement' }), options), { status: 'memory' });
  assert.deepEqual(await cache.put(record(1), options), { status: 'skipped' });
  assert.equal(writes, 2);
  assert.equal(cache.peek(url(1)).revision, 'replacement');
  assert.deepEqual(events, [{ operation: 'write', backend: 'indexeddb', category: 'access-blocked' }]);
});

test('a late read cannot overwrite a response or repopulate a removed URL', async () => {
  const reads = [Promise.withResolvers(), Promise.withResolvers()];
  const { cache } = fixture({ adapter: adapter({ get: url => reads[url.includes('/1/') ? 0 : 1].promise }) });
  const first = cache.get(url(1));
  const second = cache.get(url(2));
  await cache.put(record(1, { revision: 'new' }));
  await cache.remove(url(2));
  reads[0].resolve(record(1));
  reads[1].resolve(record(2));
  assert.equal((await first).revision, 'new');
  assert.equal(await second, null);
  assert.equal(cache.peek(url(2)), null);
});

test('malformed hits miss and cleanup uses the read revision', async () => {
  const removals = [];
  const { cache } = fixture({ adapter: adapter({
    get: async () => record(1, { data: { name: null } }),
    remove: async (...args) => { removals.push(args); return true; },
  }) });
  assert.equal(await cache.get(url(1)), null);
  assert.equal(removals.length, 1);
  assert.equal(removals[0][0], url(1));
  assert.equal(removals[0][1].ifRevision, 'initial-1');
  assert.ok(removals[0][1].signal instanceof AbortSignal);
});

test('legacy recovery stages synchronously and cannot overwrite fresher persistence', async () => {
  const transfer = Promise.withResolvers();
  const newer = record(1, { revision: 'newer', savedAt: 101, expiresAt: 101 + TTL, lastAccessed: 101 });
  let stored = newer;
  const { cache, setTime } = fixture({ adapter: adapter({
    put: async (value, { ifRevision, signal }) => {
      assert.equal(ifRevision, null);
      assert.ok(signal instanceof AbortSignal);
      await transfer.promise;
      if (stored) return { status: 'skipped' };
      stored = value;
      return { status: 'stored' };
    },
    get: async () => stored,
  }) });
  setTime(110);
  assert.ok(cache.stageLegacy(record(1)));
  assert.equal(cache.peek(url(1)).revision, 'initial-1');
  assert.equal(cache.stageLegacy(record(1, { revision: 'same-age' })), false);
  transfer.resolve();
  await cache.settled();
  assert.equal(stored, newer);
  assert.equal(cache.peek(url(1)).revision, 'newer');
  assert.equal(cache.stageLegacy(record(1)), false);
});

test('a late legacy transfer cannot replace a newer in-memory write', async () => {
  const readStarted = Promise.withResolvers();
  const read = Promise.withResolvers();
  const { cache, setTime } = fixture({ adapter: adapter({
    put: async (_, { ifRevision }) => ({ status: ifRevision === null ? 'skipped' : 'stored' }),
    get: () => { readStarted.resolve(); return read.promise; },
  }) });
  setTime(110);
  assert.ok(cache.stageLegacy(record(1)));
  await readStarted.promise;
  await cache.put(record(1, { revision: 'local', savedAt: 102, expiresAt: 102 + TTL, lastAccessed: 102 }));
  read.resolve(record(1, { revision: 'disk', savedAt: 101, expiresAt: 101 + TTL, lastAccessed: 101 }));
  await cache.settled();
  assert.equal(cache.peek(url(1)).revision, 'local');
});

for (const race of ['none', 'persistent', 'local']) {
  test(`legacy transfer compares an older persistent record before replacement (${race})`, async () => {
    let stored = record(1);
    const staged = record(1, { revision: 'legacy', savedAt: 150, expiresAt: 150 + TTL, lastAccessed: 150 });
    const replacement = record(1, { revision: 'replacement', savedAt: 160, expiresAt: 160 + TTL, lastAccessed: 160 });
    const readStarted = Promise.withResolvers();
    const comparison = Promise.withResolvers();
    const writes = [];
    const backend = adapter({
      get: () => { readStarted.resolve(); return comparison.promise; },
      put: async (value, { ifRevision, signal }) => {
        assert.ok(signal instanceof AbortSignal);
        writes.push(ifRevision);
        if (ifRevision === 'initial-1' && race === 'persistent') stored = replacement;
        if (ifRevision !== undefined && ifRevision !== stored.revision) return { status: 'skipped' };
        stored = value;
        return { status: 'stored' };
      },
    });
    const { cache, setTime } = fixture({ adapter: backend });
    setTime(200);
    assert.ok(cache.stageLegacy(staged));
    const snapshot = cache.settled();
    await readStarted.promise;
    const observed = stored;
    if (race === 'local') await cache.put(replacement);
    comparison.resolve(observed);
    await snapshot;
    assert.deepEqual(writes, [null, race === 'local' ? undefined : 'initial-1']);
    await cache.close();
    const { cache: reopened } = fixture({ now: () => 200, adapter: { ...backend, get: async () => stored } });
    const result = await reopened.get(url(1));
    assert.equal(result.revision, race === 'none' ? 'legacy' : 'replacement');
    assert.equal(result.expiresAt, race === 'none' ? staged.expiresAt : replacement.expiresAt);
    await reopened.settled();
  });
}

test('write deadline allows open, quota cleanup and a single retry', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const steps = [];
  const { cache } = fixture({ operationTimeoutMs: 100, adapter: adapter({
    put: async (_, { signal }) => {
      for (const step of ['open', 'quota abort', 'cleanup', 'retry commit']) {
        await new Promise(resolve => setTimeout(resolve, 90));
        signal.throwIfAborted();
        steps.push(step);
      }
      return { status: 'stored' };
    },
  }) });
  const write = cache.put(record(1));
  const settled = cache.settled();
  for (let i = 0; i < 4; i += 1) {
    t.mock.timers.tick(90);
    await Promise.resolve();
  }
  assert.deepEqual(await write, { status: 'stored' });
  await settled;
  assert.deepEqual(steps, ['open', 'quota abort', 'cleanup', 'retry commit']);
});

test('a stalled request cannot hold settlement and close open after a write', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const write = Promise.withResolvers();
  const controller = new AbortController();
  let closes = 0;
  const { cache } = fixture({ operationTimeoutMs: 100, adapter: adapter({
    put: () => write.promise,
    close: async () => { closes++; },
  }) });
  const result = cache.put(record(1), {
    signal: controller.signal,
    requestSettled: new Promise(() => {}),
  });
  let settled = false;
  const snapshot = cache.settled().then(() => { settled = true; });
  t.mock.timers.tick(150);
  write.resolve({ status: 'stored' });
  assert.deepEqual(await result, { status: 'stored' });
  let closed = false;
  const closing = cache.close().then(() => { closed = true; });
  t.mock.timers.tick(99);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false);
  assert.equal(closes, 0);
  t.mock.timers.tick(1);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, true);
  assert.equal(closed, true);
  await Promise.all([snapshot, closing]);
  assert.equal(closes, 1);
});

for (const cancelBeforeDeadline of [true, false]) {
  test(`request deadline ${cancelBeforeDeadline ? 'preserves queued removal' : 'ends cancellation protection'}`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const removal = Promise.withResolvers();
    const controller = new AbortController();
    const stored = record(1);
    const removals = [];
    const { cache } = fixture({ operationTimeoutMs: 100, adapter: adapter({
      remove: async (_, { ifRevision }) => {
        removals.push(ifRevision);
        return removal.promise;
      },
    }) });
    await cache.put(stored, { signal: controller.signal, requestSettled: new Promise(() => {}) });
    let finished = false;
    const snapshot = cache.settled().then(() => { finished = true; });
    t.mock.timers.tick(99);
    if (cancelBeforeDeadline) controller.abort();
    t.mock.timers.tick(1);
    await new Promise(resolve => setImmediate(resolve));
    if (cancelBeforeDeadline) {
      assert.equal(finished, false);
      assert.deepEqual(removals, [stored.revision]);
      assert.equal(cache.peek(stored.url), null);
      removal.resolve(true);
    } else {
      assert.equal(finished, true);
      controller.abort();
      assert.deepEqual(removals, []);
      assert.equal(cache.peek(stored.url).revision, stored.revision);
    }
    await snapshot;
    await cache.close();
  });
}

for (const operation of ['put', 'remove']) {
  test(`timed-out ${operation} aborts before the adapter can commit`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const received = Promise.withResolvers();
    const commit = Promise.withResolvers();
    let committed = false;
    const { cache } = fixture({ operationTimeoutMs: 100, adapter: adapter({
      [operation]: async (_, { signal }) => {
        received.resolve(signal);
        await commit.promise;
        signal.throwIfAborted();
        committed = true;
        return operation === 'put' ? { status: 'stored' } : true;
      },
    }) });
    const mutation = operation === 'put' ? cache.put(record(1)) : cache.remove(url(1));
    const signal = await received.promise;
    t.mock.timers.tick(operation === 'put' ? 500 : 300);
    assert.deepEqual(await mutation, operation === 'put' ? { status: 'memory' } : false);
    assert.ok(signal.aborted);
    commit.resolve();
    await cache.settled();
    assert.equal(committed, false);
  });
}

for (const [overlap, replace] of [[false, false], [false, true], [true, false], [true, true]]) {
  test(`a cold hit tracks a nonblocking conditional touch (${overlap ? 'overlapping' : 'single'}, ${replace ? 'replaced' : 'same revision'})`, async () => {
    const firstRead = Promise.withResolvers();
    const read = Promise.withResolvers();
    const commit = Promise.withResolvers();
    let stored = record(1);
    let reads = 0;
    const { cache, setTime } = fixture({ maxBytes: overlap ? 1024 : 0, adapter: adapter({
      get: () => overlap && reads++ === 0 ? firstRead.promise : read.promise,
      put: async (value, { ifRevision, signal }) => {
        assert.ok(signal instanceof AbortSignal);
        await commit.promise;
        if (stored.revision !== ifRevision) return { status: 'skipped' };
        stored = value;
        return { status: 'stored' };
      },
    }) });
    const first = overlap ? cache.get(url(1)) : null;
    const result = cache.get(url(1));
    let settled = false;
    const snapshot = cache.settled().then(() => { settled = true; });
    if (first) {
      firstRead.resolve(stored);
      assert.equal((await first).lastAccessed, 100);
    }
    setTime(150);
    read.resolve(stored);
    assert.equal((await result).lastAccessed, 150);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, false);
    assert.equal(stored.lastAccessed, 100);
    if (replace) stored = record(1, { revision: 'replacement', data: { name: 'new' } });
    commit.resolve();
    await snapshot;
    assert.equal(stored.lastAccessed, replace ? 100 : 150);
    assert.equal(stored.revision, replace ? 'replacement' : 'initial-1');
    assert.equal(stored.expiresAt, 100 + TTL);
  });
}

test('caller cancellation rejects as AbortError without disabling persistence or admitting a late result', async () => {
  const read = Promise.withResolvers();
  let activeSignal;
  const { cache } = fixture({ adapter: adapter({ get: (key, { signal }) => {
    activeSignal = signal;
    return key === url(1) ? read.promise : Promise.resolve(record(2));
  } }) });
  const caller = new AbortController();
  const result = cache.get(url(1), { signal: caller.signal });
  caller.abort(new Error('private reason'));
  await assert.rejects(result, { name: 'AbortError' });
  assert.ok(activeSignal.aborted);
  read.resolve(record(1));
  await cache.settled();
  assert.equal(cache.peek(url(1)), null);
  assert.equal((await cache.get(url(2))).revision, 'initial-2');
  await assert.rejects(cache.get(url(2), { signal: caller.signal }), { name: 'AbortError' });
});

test('a stalled backend drops to memory and emits only sanitized diagnostics', async () => {
  const events = [];
  let writes = 0;
  let closes = 0;
  const { cache } = fixture({
    operationTimeoutMs: 20,
    onDiagnostic: event => { events.push(event); throw new Error('ignored'); },
    adapter: adapter({
      put: () => { writes += 1; return new Promise(() => {}); },
      close: async () => { closes += 1; },
    }),
  });
  assert.deepEqual(await cache.put(record(1)), { status: 'memory' });
  assert.deepEqual(await cache.put(record(2)), { status: 'memory' });
  assert.equal(writes, 1);
  assert.deepEqual(events, [{ operation: 'write', backend: 'indexeddb', category: 'timeout' }]);
  assert.ok(cache.peek(url(1)));
  await cache.close();
  assert.equal(closes, 1);
});

test('settled includes warm touches and takes a snapshot before later writes', async () => {
  const touch = Promise.withResolvers();
  const later = Promise.withResolvers();
  const { cache } = fixture({ adapter: adapter({ put: (value, { ifRevision }) => {
    if (ifRevision === value.revision) return touch.promise;
    if (value.url === url(2)) return later.promise;
    return Promise.resolve({ status: 'stored' });
  } }) });
  await cache.put(record(1));
  await cache.get(url(1));
  const snapshot = cache.settled();
  const second = cache.put(record(2));
  let settled = false;
  void snapshot.then(() => { settled = true; });
  await Promise.resolve();
  assert.equal(settled, false);
  touch.resolve({ status: 'stored' });
  await snapshot;
  later.resolve({ status: 'stored' });
  await second;
});

test('close is idempotent and bounded, and late reads cannot publish', async () => {
  const read = Promise.withResolvers();
  const events = [];
  const { cache } = fixture({
    operationTimeoutMs: 20,
    onDiagnostic: event => events.push(event),
    adapter: adapter({ get: () => read.promise, close: () => new Promise(() => {}) }),
  });
  const result = cache.get(url(1));
  const closing = cache.close();
  assert.equal(closing, cache.close());
  read.resolve(record(1));
  assert.equal(await result, null);
  await closing;
  assert.equal(cache.peek(url(1)), null);
  assert.equal(await cache.get(url(1)), null);
  assert.deepEqual(await cache.put(record(1)), { status: 'skipped' });
  assert.equal(await cache.remove(url(1)), false);
  assert.deepEqual(events, [{ operation: 'close', backend: 'indexeddb', category: 'timeout' }]);
});

for (const timing of ['queued first', 'staged during delete', 'startup migration']) {
  for (const matched of [true, false]) {
    test(`legacy transfer respects a pending conditional delete (${timing}, ${matched ? 'matched' : 'mismatch'})`, { timeout: 2000 }, async () => {
      const first = Promise.withResolvers();
      const finishDelete = Promise.withResolvers();
      let stored = record(2, { revision: 'disk' });
      const legacy = record(2, { revision: 'legacy', savedAt: 110, lastAccessed: 110, expiresAt: 110 + TTL });
      const writes = [];
      const { cache, setTime } = fixture({
        maxEntries: timing === 'queued first' ? 0 : 1,
        adapter: adapter({
          put: async (value, { ifRevision }) => {
            if (value.url === url(1)) return first.promise;
            writes.push(ifRevision);
            if ((stored?.revision ?? null) !== ifRevision) return { status: 'skipped' };
            stored = value;
            return { status: 'stored' };
          },
          remove: async (_url, { ifRevision }) => {
            await finishDelete.promise;
            if (stored?.revision !== ifRevision) return false;
            stored = null;
            return true;
          },
          get: async () => stored,
        }),
      });
      setTime(120);
      if (timing === 'queued first') {
        cache.stageLegacy(record(1));
        assert.equal(cache.stageLegacy(legacy), false);
      }
      const deletion = cache.remove(url(2), { ifRevision: matched ? 'disk' : 'unknown' });
      if (timing === 'staged during delete') assert.equal(cache.stageLegacy(legacy), false);
      const migration = timing === 'startup migration' ? cache.migrateLegacy(legacy) : null;
      try {
        first.resolve({ status: 'stored' });
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(writes, []);
        assert.equal(cache.peek(url(2)), null);
        finishDelete.resolve();
        assert.equal(await deletion, matched);
        if (migration) assert.equal(await migration, !matched);
        await cache.settled();
        assert.deepEqual(writes, matched ? [] : [null, 'disk']);
        assert.equal(stored?.revision, matched ? undefined : 'legacy');
        assert.equal(cache.peek(url(2))?.revision, !matched && timing === 'staged during delete' ? 'legacy' : undefined);
      } finally {
        first.resolve({ status: 'stored' });
        finishDelete.resolve();
        await cache.close();
      }
    });
  }
}

for (const phase of ['queued insert', 'declined insert', 'comparison read']) {
  for (const matched of [false, true]) {
    test(`settlement hands recovery to a later conditional delete (${phase}, ${matched ? 'matched' : 'mismatch'})`, { timeout: 2000 }, async () => {
      const earlierStarted = Promise.withResolvers();
      const finishEarlier = Promise.withResolvers();
      const finishDelete = Promise.withResolvers();
      const resumed = Promise.withResolvers();
      const finishRecovery = Promise.withResolvers();
      const calls = [];
      const { cache, setTime } = fixture({
        maxEntries: 0,
        adapter: adapter({
          put(value, { ifRevision }) {
            calls.push(['put', value.url, ifRevision]);
            if (value.url === url(1) || (phase === 'declined insert' && calls.length === 1)) {
              earlierStarted.resolve();
              return finishEarlier.promise;
            }
            if (phase === 'comparison read' && calls.length === 1) return Promise.resolve({ status: 'skipped' });
            resumed.resolve();
            return finishRecovery.promise;
          },
          async get() {
            calls.push(['get']);
            earlierStarted.resolve();
            await finishEarlier.promise;
            return record(2, { revision: 'disk' });
          },
          remove: () => finishDelete.promise,
        }),
      });
      setTime(120);
      if (phase === 'queued insert') cache.stageLegacy(record(1));
      cache.stageLegacy(record(2, { revision: 'legacy', savedAt: 110, lastAccessed: 110, expiresAt: 110 + TTL }));
      await earlierStarted.promise;
      let earlierDone = false;
      let laterDone = false;
      const earlier = cache.settled().then(() => { earlierDone = true; });
      const deletion = cache.remove(url(2), { ifRevision: matched ? 'disk' : 'stale' });
      const later = cache.settled().then(() => { laterDone = true; });
      const before = [...calls];
      try {
        finishEarlier.resolve({ status: phase === 'declined insert' ? 'skipped' : 'stored' });
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(earlierDone, true);
        assert.equal(laterDone, false);
        assert.deepEqual(calls, before);

        finishDelete.resolve(matched);
        assert.equal(await deletion, matched);
        if (!matched) {
          await resumed.promise;
          assert.equal(laterDone, false);
          assert.deepEqual(calls, [...before, ['put', url(2), null]]);
          finishRecovery.resolve({ status: 'stored' });
        }
        await Promise.all([earlier, later]);
        if (matched) assert.deepEqual(calls, before);
      } finally {
        finishEarlier.resolve({ status: 'stored' });
        finishDelete.resolve(false);
        finishRecovery.resolve({ status: 'stored' });
        await cache.close();
      }
    });
  }
}

test('startup migration can leave the legacy key eligible when a newer delete arrives', { timeout: 2000 }, async () => {
  const deletes = [Promise.withResolvers(), Promise.withResolvers()];
  let removes = 0;
  let writes = 0;
  const { cache } = fixture({ adapter: adapter({
    remove: () => deletes[removes++].promise,
    put: async () => { writes += 1; return { status: 'stored' }; },
  }) });
  const firstDelete = cache.remove(url(1), { ifRevision: 'stale-1' });
  const migration = cache.migrateLegacy(record(1));
  let settled = false;
  const snapshot = cache.settled().then(() => { settled = true; });
  const secondDelete = cache.remove(url(1), { ifRevision: 'stale-2' });
  try {
    deletes[0].resolve(false);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, true);
    assert.equal(await migration, false);
    assert.equal(writes, 0);
  } finally {
    deletes[0].resolve(false);
    deletes[1].resolve(false);
    await Promise.all([firstDelete, secondDelete, snapshot]);
    await cache.close();
  }
});

for (const timing of ['before handoff', 'after handoff']) {
  for (const matched of [false, true]) {
    test(`deferred recovery reserves its position (${timing}, ${matched ? 'matched' : 'mismatch'})`, { timeout: 2000 }, async () => {
      const finishFirst = Promise.withResolvers();
      const finishDelete = Promise.withResolvers();
      const laterStarted = Promise.withResolvers();
      const finishLater = Promise.withResolvers();
      const writes = [];
      const { cache } = fixture({
        maxEntries: 0,
        adapter: adapter({
          async put(value) {
            writes.push(value.url);
            if (value.url === url(1)) await finishFirst.promise;
            if (value.url === url(3)) {
              laterStarted.resolve();
              await finishLater.promise;
            }
            return { status: 'stored' };
          },
          remove: () => finishDelete.promise,
        }),
      });
      cache.stageLegacy(record(1));
      cache.stageLegacy(record(2));
      const deletion = cache.remove(url(2), { ifRevision: 'disk' });
      let settled = false;
      const snapshot = cache.settled().then(() => { settled = true; });
      try {
        if (timing === 'before handoff') cache.stageLegacy(record(3));
        finishFirst.resolve();
        await new Promise(resolve => setImmediate(resolve));
        if (timing === 'after handoff') cache.stageLegacy(record(3));
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(writes, [url(1)]);
        assert.equal(settled, false);

        finishDelete.resolve(matched);
        assert.equal(await deletion, matched);
        await laterStarted.promise;
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(settled, true);
        assert.deepEqual(writes, matched ? [url(1), url(3)] : [url(1), url(2), url(3)]);
      } finally {
        finishFirst.resolve();
        finishDelete.resolve(matched);
        finishLater.resolve();
        await snapshot;
        await cache.close();
      }
    });
  }
}

for (const matched of [false, true]) {
  test(`recovery preserves settlement order across a later conditional write (${matched ? 'matched' : 'mismatch'})`, { timeout: 2000 }, async () => {
    const finishFirst = Promise.withResolvers();
    const finishConditional = Promise.withResolvers();
    const finishLater = Promise.withResolvers();
    const laterStarted = Promise.withResolvers();
    const submitted = [];
    const { cache } = fixture({
      maxEntries: 0,
      adapter: adapter({
        async put(value) {
          submitted.push(value.revision);
          if (value.url === url(1)) await finishFirst.promise;
          if (value.revision === 'conditional') return finishConditional.promise;
          if (value.url === url(3)) {
            laterStarted.resolve();
            await finishLater.promise;
          }
          return { status: 'stored' };
        },
      }),
    });
    cache.stageLegacy(record(1));
    cache.stageLegacy(record(2, { revision: 'legacy' }));
    let earlierDone = false;
    let includingWriteDone = false;
    const earlier = cache.settled().then(() => { earlierDone = true; });
    const write = cache.put(record(2, { revision: 'conditional' }), { ifRevision: matched ? null : 'stale' });
    const includingWrite = cache.settled().then(() => { includingWriteDone = true; });
    cache.stageLegacy(record(3));
    const status = matched ? 'stored' : 'skipped';
    try {
      finishFirst.resolve();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(earlierDone, true);
      assert.equal(includingWriteDone, false);
      assert.deepEqual(submitted, ['conditional', 'initial-1']);

      finishConditional.resolve({ status });
      assert.deepEqual(await write, { status });
      await laterStarted.promise;
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(includingWriteDone, true);
      assert.deepEqual(submitted, matched
        ? ['conditional', 'initial-1', 'initial-3']
        : ['conditional', 'initial-1', 'legacy', 'initial-3']);
    } finally {
      finishFirst.resolve();
      finishConditional.resolve({ status });
      finishLater.resolve();
      await cache.close();
    }
  });

  test(`recovery defers memory admission during a conditional write (${matched ? 'matched' : 'mismatch'})`, async () => {
    const commit = Promise.withResolvers();
    const writes = [];
    const { cache } = fixture({ adapter: adapter({
      async put(value) {
        writes.push(value.revision);
        return value.revision === 'conditional' ? commit.promise : { status: 'stored' };
      },
    }) });
    const write = cache.put(record(1, { revision: 'conditional' }), { ifRevision: matched ? null : 'stale' });
    const admitted = cache.stageLegacy(record(1, { revision: 'legacy' }));
    const immediate = cache.peek(url(1));
    const status = matched ? 'stored' : 'skipped';
    commit.resolve({ status });
    assert.deepEqual(await write, { status });
    await cache.settled();
    assert.equal(admitted, false);
    assert.equal(immediate, null);
    assert.equal(cache.peek(url(1))?.revision, matched ? 'conditional' : 'legacy');
    assert.deepEqual(writes, matched ? ['conditional'] : ['conditional', 'legacy']);
  });
}
