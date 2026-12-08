import { test, expect } from './fixtures.js';

async function setup(page) {
  await page.goto('./');
  await page.evaluate(async () => {
    const { createIndexedDbCache } = await import('./js/storage/indexeddb-cache.js');
    const { estimateRecordBytes } = await import('./js/storage/contracts.js');
    const { createResourceCache } = await import('./js/storage/resource-cache.js');
    const name = 'dexpermuter-api-cache';
    const ttl = 604800000;
    const url = id => `https://pokeapi.co/api/v2/pokemon/${id}/`;
    let time = 100;
    const now = () => time;
    const validateResource = (_, data) => typeof data.name === 'string';
    const record = (id, fields = {}) => {
      const row = { url: url(id), data: { name: 'pokémon' }, schemaVersion: 1, revision: `initial-${id}`,
        savedAt: time, expiresAt: time + ttl, lastAccessed: time, ...fields };
      return { ...row, estimatedBytes: estimateRecordBytes(row) };
    };
    const open = version => new Promise((resolve, reject) => {
      const request = indexedDB.open(name, version);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    async function raw(mode, work) {
      const db = await open(1);
      try {
        return await new Promise((resolve, reject) => {
          const tx = db.transaction(['responses', 'metadata'], mode);
          const results = work(tx.objectStore('responses'), tx.objectStore('metadata'));
          tx.oncomplete = () => resolve(results?.map(request => request.result));
          tx.onabort = () => reject(tx.error);
        });
      } finally { db.close(); }
    }
    const inspect = async () => {
      const [rows, totals] = await raw('readonly', (rows, metadata) => [rows.getAll(), metadata.get('totals')]);
      return { rows, totals, bytes: rows.reduce((sum, row) => sum + estimateRecordBytes(row), 0) };
    };
    const create = options => createIndexedDbCache({ now, validateResource, ...options });
    globalThis.cacheTest = { create, createFacade: adapter => createResourceCache({ now, validateResource, adapter }),
      record, url, raw, open, inspect, setTime: value => { time = value; }, ttl };
  });
}

test('creates the schema, commits replacements and removes across reopen', async ({ page }) => {
  await setup(page);
  const result = await page.evaluate(async () => {
    const { create, record, open, url, inspect } = cacheTest;
    const first = create();
    const stored = await first.put(record(1));
    await first.close();
    const db = await open(1);
    const tx = db.transaction('responses');
    const store = tx.objectStore('responses');
    const schema = [db.version, [...db.objectStoreNames], store.keyPath, store.index('expiresAt').keyPath,
      store.index('lastAccessedUrl').keyPath];
    db.close();
    const second = create();
    const original = await second.get(url(1));
    const replacement = record(1, { revision: 'new', data: { name: 'é⚡ longer' } });
    await second.put(replacement);
    const updated = await inspect();
    const removed = await second.remove(url(1), { ifRevision: 'new' });
    const final = await inspect();
    await second.close();
    return { stored, schema, original, updated, removed, final };
  });
  expect(result.stored.status).toBe('stored');
  expect(result.schema).toEqual([1, ['metadata', 'responses'], 'url', 'expiresAt', ['lastAccessed', 'url']]);
  expect(result.original.revision).toBe('initial-1');
  expect(result.updated.rows[0].revision).toBe('new');
  expect(result.updated.totals).toEqual({ entries: 1, estimatedBytes: result.updated.bytes });
  expect(result.removed).toBe(true);
  expect(result.final.totals).toEqual({ entries: 0, estimatedBytes: 0 });
});

test('enforces expiry and deterministic count and UTF-8 byte eviction', async ({ page }) => {
  await setup(page);
  const result = await page.evaluate(async () => {
    const { create, record, inspect, setTime, ttl, url } = cacheTest;
    const small = record(1);
    const cache = create({ maxEntries: 2, maxBytes: small.estimatedBytes * 2 + 10 });
    await cache.put(record(1));
    await cache.put(record(2));
    await cache.put(record(3));
    const tied = (await inspect()).rows.map(row => row.url);
    const skipped = await cache.put(record(1));
    setTime(110);
    const large = record(4, { data: { name: '⚡'.repeat(90) } });
    const write = await cache.put(large);
    const evicted = await inspect();
    setTime(110 + ttl);
    const expired = await cache.get(url(4));
    await cache.put(record(5));
    const final = await inspect();
    return { tied, skipped, write, evicted, expired, final, urls: [2, 3, 4, 5].map(url) };
  });
  expect(result.tied).toEqual(result.urls.slice(0, 2));
  expect(result.skipped.status).toBe('skipped');
  expect(result.write.status).toBe('stored');
  expect(result.evicted.rows.map(row => row.url)).toEqual(result.urls.slice(2, 3));
  expect(result.evicted.totals.estimatedBytes).toBe(result.evicted.bytes);
  expect(result.expired).toBeNull();
  expect(result.final.rows.map(row => row.url)).toEqual(result.urls.slice(3));
});

test('repairs missing and plausible-but-incorrect totals and drops invalid rows', async ({ page }) => {
  await setup(page);
  const result = await page.evaluate(async () => {
    const { create, record, raw, inspect } = cacheTest;
    const first = create();
    await first.put(record(1));
    await raw('readwrite', (rows, totals) => {
      rows.put({ ...record(2), estimatedBytes: 1 });
      rows.put(record(3, { schemaVersion: 2 }));
      totals.delete('totals');
    });
    await first.put(record(4));
    const missing = await inspect();
    await first.close();
    await raw('readwrite', (_, totals) => {
      totals.put({ entries: 3, estimatedBytes: 384 }, 'totals');
    });
    const reopened = create();
    await reopened.put(record(5));
    return { missing, wrong: await inspect() };
  });
  expect(result.missing.totals).toEqual({ entries: 3, estimatedBytes: result.missing.bytes });
  expect(result.missing.rows.every(row => row.schemaVersion === 1 && row.estimatedBytes > 1)).toBe(true);
  expect(result.wrong.totals).toEqual({ entries: 4, estimatedBytes: result.wrong.bytes });
});

test('guards revision touches, deletes and older replacements', async ({ page }) => {
  await setup(page);
  const result = await page.evaluate(async () => {
    const { create, record, setTime, url, ttl } = cacheTest;
    const cache = create();
    const original = record(1);
    await cache.put(original);
    setTime(120);
    const newer = record(1, { revision: 'new' });
    await cache.put(newer, { ifRevision: original.revision });
    setTime(130);
    const staleTouch = await cache.put({ ...original, lastAccessed: 130 }, { ifRevision: original.revision });
    const staleRemove = await cache.remove(url(1), { ifRevision: original.revision });
    const staleData = await cache.put({ ...original, revision: 'old-data' }, { ifRevision: newer.revision });
    const touch = await cache.put({ ...newer, lastAccessed: 130, data: { name: 'ignored' } }, { ifRevision: newer.revision });
    const data = await cache.get(url(1));
    await cache.remove(url(1));
    const missingTouch = await cache.put(newer, { ifRevision: newer.revision });
    return { staleTouch, staleRemove, staleData, touch, data, missingTouch, ttl };
  });
  expect([result.staleTouch.status, result.staleData.status, result.missingTouch.status]).toEqual(Array(3).fill('skipped'));
  expect(result.staleRemove).toBe(false);
  expect(result.touch.status).toBe('stored');
  expect(result.data).toMatchObject({ revision: 'new', lastAccessed: 130, expiresAt: result.ttl + 120,
    data: { name: 'pokémon' } });
});

test('serializes competing writes and accounting across pages', async ({ page, context }) => {
  const other = await context.newPage();
  await Promise.all([setup(page), setup(other)]);
  const write = (target, id) => target.evaluate(async id => {
    const { create, record } = cacheTest;
    const sample = record(1);
    const cache = create({ maxEntries: 2, maxBytes: 2 * sample.estimatedBytes });
    const insert = cache.put(record(1, { revision: id === 2 ? 'tab-a' : 'tab-b' }), { ifRevision: null });
    const followUp = cache.put(record(id));
    const results = await Promise.all([insert, followUp]);
    return [results[0].status, results[1].status];
  }, id);
  const [a, b] = await Promise.all([write(page, 2), write(other, 3)]);
  const inspected = await page.evaluate(() => cacheTest.inspect());
  expect([a[0], b[0]].filter(status => status === 'stored')).toHaveLength(1);
  expect(inspected.rows.map(row => row.url.split('/').at(-2))).toEqual(['2', '3']);
  expect(inspected.totals).toEqual({ entries: 2, estimatedBytes: inspected.bytes });
});

test('an abort after the native put request succeeds rolls back rows and totals', async ({ page }) => {
  await setup(page);
  const result = await page.evaluate(async () => {
    const { create, record, inspect } = cacheTest;
    const cache = create();
    await cache.put(record(1));
    const controller = new AbortController();
    const nativePut = IDBObjectStore.prototype.put;
    let requestSucceeded = false;
    IDBObjectStore.prototype.put = function (value, ...args) {
      const request = nativePut.call(this, value, ...args);
      if (value.revision === 'initial-2') request.addEventListener('success', () => {
        requestSucceeded = true;
        controller.abort();
      });
      return request;
    };
    try {
      const error = await cache.put(record(2), { signal: controller.signal }).catch(error => error.name);
      const after = await inspect();
      const next = await cache.put(record(3));
      return { error, requestSucceeded, after, next };
    } finally { IDBObjectStore.prototype.put = nativePut; }
  });
  expect(result.requestSucceeded).toBe(true);
  expect(result.error).toBe('AbortError');
  expect(result.after.rows).toHaveLength(1);
  expect(result.after.totals).toEqual({ entries: 1, estimatedBytes: result.after.bytes });
  expect(result.next.status).toBe('stored');
});

for (const failRetry of [false, true]) {
  test(`quota cleanup commits before the one retry (${failRetry ? 'retry fails' : 'retry succeeds'})`, async ({ page }) => {
    await setup(page);
    const result = await page.evaluate(async failRetry => {
      const { create, createFacade, record, inspect, setTime, url } = cacheTest;
      const events = [];
      const cache = create({ onDiagnostic: event => events.push(event) });
      const facade = createFacade(cache);
      const team = 'dexpermuter:challenges:v1:sentinel';
      localStorage.setItem(team, 'team bytes');
      localStorage.setItem('other-app', 'unrelated bytes');
      await cache.put(record(1));
      await cache.put(record(2));
      setTime(110);
      const nativePut = IDBObjectStore.prototype.put;
      const nativeDelete = IDBCursor.prototype.delete;
      const sequence = [];
      let attempts = 0;
      IDBObjectStore.prototype.put = function (value, ...args) {
        if (value.revision === 'initial-3') {
          attempts += 1;
          sequence.push('write');
          if (attempts === 1 || failRetry) throw new DOMException('fault injection', 'QuotaExceededError');
        }
        return nativePut.call(this, value, ...args);
      };
      IDBCursor.prototype.delete = function () {
        this.source.objectStore.transaction.addEventListener('complete', () => sequence.push('cleanup committed'), { once: true });
        return nativeDelete.call(this);
      };
      try {
        const outcome = await facade.put(record(3));
        const again = failRetry ? await facade.put(record(3)) : null;
        const memory = facade.peek(url(3));
        const after = await inspect();
        return { outcome, sequence, attempts, again, memory, after, events,
          sentinels: [localStorage.getItem(team), localStorage.getItem('other-app')] };
      } finally {
        IDBObjectStore.prototype.put = nativePut;
        IDBCursor.prototype.delete = nativeDelete;
        await facade.close();
      }
    }, failRetry);
    expect(result.sequence, JSON.stringify(result)).toEqual(['write', 'cleanup committed', 'write']);
    expect(result.attempts).toBe(2);
    expect(result.outcome.status).toBe(failRetry ? 'memory' : 'stored');
    if (failRetry) expect(result.again.status).toBe('memory');
    expect(result.memory.revision).toBe('initial-3');
    expect(result.after.totals).toEqual({ entries: failRetry ? 1 : 2, estimatedBytes: result.after.bytes });
    expect(result.events.every(event => event.category === 'quota' && event.backend === 'indexeddb')).toBe(true);
    expect(result.sentinels).toEqual(['team bytes', 'unrelated bytes']);
  });
}

test('closes on a native version change and declines a newer database without resetting it', async ({ page }) => {
  await setup(page);
  const result = await page.evaluate(async () => {
    const { create, open, record } = cacheTest;
    const cache = create();
    await cache.put(record(1));
    const versionTwo = await open(2);
    const raw = await new Promise((resolve, reject) => {
      const request = versionTwo.transaction('responses').objectStore('responses').get(record(1).url);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    versionTwo.close();
    const previous = await cache.get(record(1).url).catch(error => error.category);
    const reopened = await create().get(record(1).url).catch(error => error.category);
    return { previous, reopened, revision: raw.revision };
  });
  expect(result).toEqual({ previous: 'version', reopened: 'version', revision: 'initial-1' });
});

for (const mode of ['blocked', 'timeout', 'close']) {
  test(`releases a connection delivered after an abandoned open (${mode})`, async ({ page }) => {
    await setup(page);
    const result = await page.evaluate(async mode => {
      const { create, record, open } = cacheTest;
      const seed = create();
      await seed.put(record(1));
      await seed.close();
      const native = await open(1);
      const request = { result: native };
      const opened = Promise.withResolvers();
      const events = [];
      let closed = 0;
      const close = native.close.bind(native);
      native.close = () => { closed += 1; close(); };
      const cache = create({
        getIndexedDB: () => ({ open() { opened.resolve(); return request; } }),
        phaseTimeoutMs: 30,
        onDiagnostic: event => events.push(event),
      });
      const pending = cache.get(record(1).url).catch(error => error.category ?? error.name);
      await opened.promise;
      if (mode === 'blocked') request.onblocked();
      if (mode === 'close') await cache.close();
      const error = await pending;
      request.onsuccess();
      await cache.close();
      return { closed, error, events };
    }, mode);
    expect(result.closed).toBe(1);
    expect(result.error).toBe({ blocked: 'access-blocked', timeout: 'timeout', close: 'AbortError' }[mode]);
    expect(result.events.map(event => event.operation)).toEqual(mode === 'close' ? [] : ['open']);
  });
}

test('an operation waiting on a locked store times out and never commits when released', async ({ page }) => {
  await setup(page);
  const result = await page.evaluate(async () => {
    const { create, record, open, inspect } = cacheTest;
    const cache = create({ phaseTimeoutMs: 150 });
    await cache.put(record(1));
    const connection = await open(1);
    const lock = connection.transaction('responses', 'readwrite');
    const store = lock.objectStore('responses');
    const committed = new Promise(resolve => { lock.oncomplete = resolve; });
    let keepAlive = true;
    function hold() {
      if (keepAlive) store.get(record(1).url).onsuccess = hold;
    }
    hold();
    const outcome = await cache.put(record(2)).catch(error => error.category);
    keepAlive = false;
    await committed;
    connection.close();
    return { outcome, revisions: (await inspect()).rows.map(row => row.revision) };
  });
  expect(result).toEqual({ outcome: 'timeout', revisions: ['initial-1'] });
});

test('missing or blocked IndexedDB falls back through the facade', async ({ page }) => {
  await setup(page);
  const result = await page.evaluate(async () => {
    const { create, createFacade, record, url } = cacheTest;
    return Promise.all([() => undefined, () => { throw new DOMException('private text', 'SecurityError'); }].map(async getIndexedDB => {
      const events = [];
      const facade = createFacade(create({ getIndexedDB, onDiagnostic: event => events.push(event) }));
      const write = await facade.put(record(1));
      const hit = await facade.get(url(1));
      await facade.close();
      return { status: write.status, revision: hit.revision, event: events[0] };
    }));
  });
  expect(result).toEqual(['unavailable', 'access-blocked'].map(category => ({
    status: 'memory', revision: 'initial-1', event: { operation: 'open', backend: 'indexeddb', category },
  })));
});

for (const mode of ['timeout', 'cancel', 'quota']) {
  test(`settles without a delayed native terminal callback (${mode})`, async ({ page }) => {
    await setup(page);
    const result = await page.evaluate(async mode => {
      const { create, record, url, inspect } = cacheTest;
      const events = [];
      // Seed and upgrade under the default watchdog so slow runners cannot time out setup.
      const seed = create();
      await seed.put(record(1));
      await seed.put(record(2));
      await seed.close();
      const cache = create({ phaseTimeoutMs: 100, onDiagnostic: event => events.push(event) });
      await cache.get(url(1));

      const terminal = mode === 'quota' ? 'onabort' : 'oncomplete';
      const original = Object.getOwnPropertyDescriptor(IDBTransaction.prototype, terminal);
      const eventReady = Promise.withResolvers();
      const nativePut = IDBObjectStore.prototype.put;
      let attempts = 0;
      Object.defineProperty(IDBTransaction.prototype, terminal, {
        ...original,
        set(handler) {
          original.set.call(this, event => eventReady.resolve(() => handler.call(this, event)));
        },
      });
      if (mode === 'quota') {
        IDBObjectStore.prototype.put = function (value, ...keys) {
          if (value.revision === 'initial-3' && ++attempts === 1) {
            throw new DOMException('fault injection', 'QuotaExceededError');
          }
          return nativePut.call(this, value, ...keys);
        };
      }

      const controller = new AbortController();
      const operation = mode === 'quota' ? cache.put(record(3)) : cache.get(url(1), { signal: controller.signal });
      const outcome = operation.then(() => 'success', error => error.category ?? error.name);
      const beforeRelease = promise => Promise.race([
        promise,
        new Promise(resolve => setTimeout(() => resolve('pending'), 600)),
      ]);
      try {
        const release = await eventReady.promise;
        if (mode === 'cancel') controller.abort();
        const error = await beforeRelease(outcome);
        const disabled = error === 'timeout' ? await cache.get(url(1)).catch(error => error.category) : null;
        const closed = await beforeRelease(cache.close().then(() => true));
        Object.defineProperty(IDBTransaction.prototype, terminal, original);
        release();
        return { error, disabled, closed, afterRelease: await outcome,
          attempts, events, revisions: (await inspect()).rows.map(row => row.revision) };
      } finally {
        Object.defineProperty(IDBTransaction.prototype, terminal, original);
        IDBObjectStore.prototype.put = nativePut;
        await cache.close();
      }
    }, mode);
    const expected = mode === 'cancel' ? 'AbortError' : 'timeout';
    expect(result).toEqual({
      error: expected, disabled: mode === 'cancel' ? null : 'timeout', closed: true,
      afterRelease: expected, attempts: mode === 'quota' ? 1 : 0,
      events: mode === 'cancel' ? [] : [{
        operation: mode === 'quota' ? 'write' : 'read', backend: 'indexeddb', category: 'timeout',
      }],
      revisions: ['initial-1', 'initial-2'],
    });
  });
}

test('quota cleanup preserves other live rows when a second connection supersedes the write', async ({ page }) => {
  await setup(page);
  const result = await page.evaluate(async () => {
    const { create, open, record, inspect } = cacheTest;
    const cache = create();
    const target = record(1);
    await cache.put(target);
    await cache.put(record(2));
    const replacement = record(1, { revision: 'external1' });
    const attempted = record(1, { revision: 'attempted' });
    const external = await open(1);
    const nativePut = IDBObjectStore.prototype.put;
    let attempts = 0;
    IDBObjectStore.prototype.put = function (value, ...keys) {
      if (value.revision === attempted.revision) {
        attempts += 1;
        const tx = external.transaction('responses', 'readwrite');
        nativePut.call(tx.objectStore('responses'), replacement);
        throw new DOMException('fault injection', 'QuotaExceededError');
      }
      return nativePut.call(this, value, ...keys);
    };
    try {
      const outcome = await cache.put(attempted, { ifRevision: target.revision });
      const final = await inspect();
      return { outcome, attempts, revisions: final.rows.map(row => row.revision), totals: final.totals, bytes: final.bytes };
    } finally {
      IDBObjectStore.prototype.put = nativePut;
      external.close();
      await cache.close();
    }
  });
  expect(result.outcome.status).toBe('skipped');
  expect(result.attempts).toBe(1);
  expect(result.revisions).toEqual(['external1', 'initial-2']);
  expect(result.totals).toEqual({ entries: 2, estimatedBytes: result.bytes });
});
