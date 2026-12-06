import { test, expect, API_ROOT, CACHE_PREFIX } from './fixtures.js';
import { TEAM_PREFIX } from '../../js/storage/team-storage.js';

const resource = API_ROOT + 'generation/1/?limit=1';
const legacyKey = CACHE_PREFIX + resource;

test('startup keeps the legacy bytes until native transaction completion and preserves expiry across reopen', async ({ page, api }) => {
  await page.goto('./');
  const result = await page.evaluate(async ({ resource, legacyKey }) => {
    const { validateResource } = await import('./js/api.js');
    const { createIndexedDbCache } = await import('./js/storage/indexeddb-cache.js');
    const { createResourceCache } = await import('./js/storage/resource-cache.js');
    const { createLegacyCache } = await import('./js/storage/legacy-cache.js');
    const now = () => 10_000;
    const savedAt = 5000;
    const raw = JSON.stringify({ savedAt, data: { name: 'generation' } });
    localStorage.setItem(legacyKey, raw);
    const options = { validateResource, now };
    const cache = createResourceCache({ ...options, adapter: createIndexedDbCache(options) });
    const descriptor = Object.getOwnPropertyDescriptor(IDBTransaction.prototype, 'oncomplete');
    const terminal = Promise.withResolvers();
    Object.defineProperty(IDBTransaction.prototype, 'oncomplete', {
      ...descriptor,
      set(listener) {
        descriptor.set.call(this, event => {
          if (this.mode === 'readwrite') terminal.resolve(() => listener.call(this, event));
          else listener.call(this, event);
        });
      },
    });
    let before;
    try {
      const migrating = createLegacyCache({ ...options, cache }).migrate();
      const finish = await terminal.promise;
      before = localStorage.getItem(legacyKey);
      finish();
      await migrating;
    } finally {
      Object.defineProperty(IDBTransaction.prototype, 'oncomplete', descriptor);
      await cache.close();
    }
    const reopened = createIndexedDbCache(options);
    const record = await reopened.get(resource);
    await reopened.close();
    return { before, raw, after: localStorage.getItem(legacyKey), record };
  }, { resource, legacyKey });
  expect(result.before).toBe(result.raw);
  expect(result.after).toBeNull();
  expect(result.record).toMatchObject({
    url: resource, data: { name: 'generation' }, savedAt: 5000,
    lastAccessed: 5000, expiresAt: 5000 + 604_800_000,
  });
  expect(api.calls).toHaveLength(0);
});

test('team quota retry completes synchronously and all valid candidates reach IndexedDB', async ({ page, api }) => {
  await page.goto('./');
  const result = await page.evaluate(async ({ resource, legacyKey, teamPrefix }) => {
    const { validateResource } = await import('./js/api.js');
    const { createIndexedDbCache } = await import('./js/storage/indexeddb-cache.js');
    const { createResourceCache } = await import('./js/storage/resource-cache.js');
    const { createLegacyCache } = await import('./js/storage/legacy-cache.js');
    const { createTeamStorage } = await import('./js/storage/team-storage.js');
    const savedAt = Date.now();
    const resources = [resource, ...Array.from({ length: 11 }, (_, i) =>
      new URL(`../${i + 2}/`, resource).href)];
    const prefix = legacyKey.slice(0, -resource.length);
    for (const [index, url] of resources.entries()) {
      localStorage.setItem(prefix + url, JSON.stringify({ savedAt: savedAt - index, data: { name: 'disposable' } }));
    }
    const keep = [[teamPrefix + 'neighbor', 'team bytes'], ['unrelated', 'other bytes'], ['dexpermuter:v2:' + resource, 'future bytes']];
    for (const [key, value] of keep) localStorage.setItem(key, value);
    const adapter = createIndexedDbCache({ validateResource });
    const cache = createResourceCache({ validateResource, adapter, maxEntries: 1 });
    const { recoverQuota } = createLegacyCache({ validateResource, cache });
    const originalSet = Storage.prototype.setItem;
    let attempts = 0;
    const teamKey = teamPrefix + 'draft';
    Storage.prototype.setItem = function (key, value) {
      if (key === teamKey) {
        attempts += 1;
        if (this.getItem(legacyKey) !== null) throw new DOMException('Full', 'QuotaExceededError');
      }
      return originalSet.call(this, key, value);
    };
    try {
      const team = createTeamStorage({ recoverLegacyQuota: recoverQuota });
      team.write('draft', 'user bytes', { expectedRevision: team.read('draft').revision });
      const immediately = {
        saved: localStorage.getItem(teamKey),
        legacyRemaining: resources.filter(url => localStorage.getItem(prefix + url) !== null).length,
        memory: cache.peek(resource)?.data.name,
        sentinels: keep.every(([key, value]) => localStorage.getItem(key) === value),
      };
      await cache.settled();
      const records = await Promise.all(resources.map(url => adapter.get(url)));
      const followUp = await cache.put({
        ...records[0], url: new URL('../13/', resource).href, revision: crypto.randomUUID(),
      });
      return { immediately, attempts, persisted: records.filter(record => record?.data.name === 'disposable').length, followUp };
    } finally {
      Storage.prototype.setItem = originalSet;
      await cache.close();
    }
  }, { resource, legacyKey, teamPrefix: TEAM_PREFIX });
  expect(result).toEqual({
    immediately: { saved: 'user bytes', legacyRemaining: 0, memory: 'disposable', sentinels: true },
    attempts: 2, persisted: 12, followUp: { status: 'stored' },
  });
  expect(api.calls).toHaveLength(0);
});

test('the default page leaves startup migration and team quota recovery inactive', async ({ page, api }) => {
  const values = [[legacyKey, JSON.stringify({ savedAt: Date.now(), data: { name: 'generation' } })],
    [CACHE_PREFIX + API_ROOT + 'generation/2/', '{broken']];
  await page.addInitScript(({ values, teamPrefix }) => {
    for (const [key, value] of values) localStorage.setItem(key, value);
    const native = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key.startsWith(teamPrefix)) throw new DOMException('Full', 'QuotaExceededError');
      return native.call(this, key, value);
    };
  }, { values, teamPrefix: TEAM_PREFIX });
  await page.goto('./');
  await page.getByRole('button', { name: 'New team', exact: true }).click();
  await expect(page.locator('#team-status')).toContainText('not saved');
  expect(await page.evaluate(keys => keys.map(key => [key, localStorage.getItem(key)]), values.map(([key]) => key))).toEqual(values);
  expect(api.calls).toHaveLength(0);
});
