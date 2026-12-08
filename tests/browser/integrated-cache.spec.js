import { test, expect, activateCache, apiData, downloadBackup, freezeTime, submit, API_ROOT, CACHE_PREFIX } from './fixtures.js';
import { TEAM_PREFIX } from '../../js/storage/team-storage.js';

for (const backend of ['memory', 'indexeddb']) {
  test(`explicit ${backend} integration serves warm responses without localStorage`, async ({ page, api }) => {
    await activateCache(page, backend);
    await page.goto('./');
    await submit(page, '1');
    await expect(page.locator('#results-status')).toContainText('4 loaded');
    expect(await page.evaluate(prefix => Object.keys(localStorage).filter(key => key.startsWith(prefix)), CACHE_PREFIX)).toEqual([]);
    const calls = api.calls.length;
    expect(calls).toBe(12);
    api.denyApi();
    await submit(page, '10');
    await expect(page.locator('#results-status')).toContainText('4 loaded');
    expect(api.calls).toHaveLength(calls);
    await page.reload();
    await submit(page, '1');
    if (backend === 'indexeddb') {
      await expect(page.locator('#results-status')).toContainText('4 loaded');
      expect(api.calls).toHaveLength(calls);
    } else {
      await expect(page.locator('#results-status')).toContainText('4 failed');
      expect(api.calls).toHaveLength(calls + 8);
    }
  });
}

test('active integration invokes team quota recovery', async ({ page, api }) => {
  const legacyKey = CACHE_PREFIX + API_ROOT + 'generation/42/';
  await activateCache(page, 'memory');
  await page.addInitScript(key => {
    const native = Storage.prototype.setItem;
    native.call(localStorage, key, JSON.stringify({ savedAt: Date.now(), data: { id: 42 } }));
    let fail = true;
    Storage.prototype.setItem = function (name, value) {
      if (name.startsWith('dexpermuter:challenges:v1:') && fail) {
        fail = false;
        window.__teamQuotaInjected = true;
        native.call(this, key, JSON.stringify({ savedAt: Date.now(), data: { id: 42 } }));
        throw new DOMException('Full', 'QuotaExceededError');
      }
      return native.call(this, name, value);
    };
  }, legacyKey);
  await page.goto('./');
  await page.getByRole('button', { name: 'New team', exact: true }).click();
  await expect(page.locator('#team-status')).toContainText('Saved');
  expect(await page.evaluate(key => [window.__teamQuotaInjected, localStorage.getItem(key)], legacyKey)).toEqual([true, null]);
  expect(api.calls).toHaveLength(0);
});

for (const fault of ['quota', 'access', 'open', 'watchdog', 'abort']) {
  test(`active IndexedDB preserves search and team export during ${fault} failure`, async ({ page, api }) => {
    await activateCache(page, 'indexeddb');
    await page.goto('./');
    const resource = API_ROOT + 'pokemon/1/';
    await page.evaluate(({ fault, resource }) => {
      const open = IDBFactory.prototype.open;
      const put = IDBObjectStore.prototype.put;
      const indexedDB = Object.getOwnPropertyDescriptor(window, 'indexedDB');
      window.__faultCount = 0;
      window.__restoreStorage = () => {
        IDBFactory.prototype.open = open;
        IDBObjectStore.prototype.put = put;
        if (fault === 'access') {
          if (indexedDB) Object.defineProperty(window, 'indexedDB', indexedDB);
          else delete window.indexedDB;
        }
      };
      if (fault === 'access') {
        Object.defineProperty(window, 'indexedDB', {
          configurable: true,
          get() {
            window.__faultCount++;
            throw new DOMException('Injected storage access error', 'SecurityError');
          },
        });
      } else if (fault === 'open' || fault === 'watchdog') {
        IDBFactory.prototype.open = function (name, ...args) {
          if (name !== 'dexpermuter-api-cache') return open.call(this, name, ...args);
          window.__faultCount++;
          if (fault === 'open') throw new DOMException('Injected open error', 'InvalidStateError');
          // A request fixture that never dispatches a terminal event exercises the real open watchdog.
          return {};
        };
      } else {
        IDBObjectStore.prototype.put = function (value, ...keys) {
          if (this.name !== 'responses' || value.url !== resource) return put.call(this, value, ...keys);
          window.__faultCount++;
          if (fault === 'quota') throw new DOMException('Injected write quota', 'QuotaExceededError');
          const request = put.call(this, value, ...keys);
          request.addEventListener('success', () => this.transaction.abort(), { once: true });
          return request;
        };
      }
    }, { fault, resource });
    try {
      await submit(page, '1');
      await expect(page.locator('#results-status')).toContainText('4 loaded');
      expect(await page.evaluate(() => window.__faultCount)).toBe(fault === 'quota' ? 2 : 1);
      await page.getByRole('button', { name: 'New team', exact: true }).click();
      await page.locator('.team-member-button[data-number="1"]').click();
      await page.getByLabel('Team notes', { exact: true }).fill('Preserved during cache failure');
      const backup = await downloadBackup(page, '#backup-current');
      expect(backup.teams[0]).toMatchObject({
        note: 'Preserved during cache failure',
        members: [{ number: 1, name: 'Bulbasaur' }],
      });
      api.denyApi();
      const calls = api.calls.length;
      await submit(page, '10');
      await expect(page.locator('#results-status')).toContainText('4 loaded');
      expect(api.calls).toHaveLength(calls);
      expect(await page.evaluate(prefix => Object.keys(localStorage).some(key => key.startsWith(prefix)), CACHE_PREFIX)).toBe(false);
    } finally {
      await page.evaluate(() => window.__restoreStorage());
    }
    if (fault === 'quota' || fault === 'abort') {
      const revision = await cachedRevision(page, resource);
      expect(revision).toBeNull();
    }
  });
}

async function cachedRevision(page, url) {
  return page.evaluate(async url => {
    const { createIndexedDbCache } = await import('./js/storage/indexeddb-cache.js');
    const { validateResource } = await import('./js/api.js');
    const cache = createIndexedDbCache({ validateResource });
    try {
      return (await cache.get(url))?.revision ?? null;
    } finally {
      await cache.close();
    }
  }, url);
}

test('startup resumes migration after a tab closes between commit and legacy cleanup', async ({ page, context, api }) => {
  const url = API_ROOT + 'pokemon/1/';
  const key = CACHE_PREFIX + url;
  // Hold the clock so the transaction watchdog cannot clean up in place of the reopened tab.
  await freezeTime(page);
  await page.addInitScript(({ key, data }) => {
    localStorage.setItem(key, JSON.stringify({ savedAt: Date.now(), data }));
    const original = Object.getOwnPropertyDescriptor(IDBTransaction.prototype, 'oncomplete');
    Object.defineProperty(IDBTransaction.prototype, 'oncomplete', {
      ...original,
      set(listener) {
        if (this.mode !== 'readwrite') return original.set.call(this, listener);
        return original.set.call(this, () => { window.__migrationCommitted = true; });
      },
    });
  }, { key, data: apiData('pokemon/1/') });
  await activateCache(page, 'indexeddb');
  await page.goto('./');
  await page.clock.runFor(1);
  await expect.poll(() => page.evaluate(() => window.__migrationCommitted)).toBe(true);
  const originalRevision = await cachedRevision(page, url);
  expect(originalRevision).toBeTruthy();
  expect(await page.evaluate(key => localStorage.getItem(key), key)).not.toBeNull();
  await page.close();
  const reopened = await context.newPage();
  await freezeTime(reopened);
  await activateCache(reopened, 'indexeddb');
  await reopened.goto('./');
  await reopened.clock.runFor(1);
  await expect.poll(() => reopened.evaluate(key => localStorage.getItem(key), key)).toBeNull();
  expect(await cachedRevision(reopened, url)).toBe(originalRevision);
  expect(api.calls).toHaveLength(0);
});

test('legacy and activated tabs share teams while keeping API writes separate', async ({ page, context, api }) => {
  await freezeTime(page);
  await page.goto('./');
  await submit(page, '1');
  await expect(page.locator('#results-status')).toContainText('4 loaded');
  const legacyKeys = await page.evaluate(prefix => Object.keys(localStorage).filter(key => key.startsWith(prefix)), CACHE_PREFIX);
  expect(legacyKeys).toHaveLength(12);
  await page.getByRole('button', { name: 'New team', exact: true }).click();
  const active = await context.newPage();
  await freezeTime(active);
  await activateCache(active, 'indexeddb');
  await active.goto('./');
  await expect.poll(() => active.evaluate(prefix => Object.keys(localStorage).filter(key => key.startsWith(prefix)), CACHE_PREFIX)).toEqual([]);
  await active.getByRole('button', { name: 'Continue team', exact: true }).click();
  const teamKey = await active.evaluate(prefix => Object.keys(localStorage).find(key => key.startsWith(prefix)), TEAM_PREFIX);
  expect(teamKey).toBeTruthy();
  const calls = api.calls.length;
  await submit(active, '1');
  await expect(active.locator('#results-status')).toContainText('4 loaded');
  expect(api.calls).toHaveLength(calls);

  await page.getByLabel('Team notes', { exact: true }).fill('Legacy-tab edit');
  await active.locator('.team-member-button[data-number="1"]').click();
  await expect(page.locator('#team-conflict')).toBeVisible();
  await expect(page.getByLabel('Team notes', { exact: true })).toHaveValue('Legacy-tab edit');
  const backup = await downloadBackup(page);
  expect(backup.teams).toHaveLength(2);
  expect(backup.teams.some(team => team.note === 'Legacy-tab edit')).toBe(true);
  expect(await active.evaluate(prefix => Object.keys(localStorage).filter(key => key.startsWith(prefix)), CACHE_PREFIX)).toEqual([]);

  await submit(page, '4');
  await expect(page.locator('#results-status')).toContainText('3 loaded');
  expect(await active.evaluate(prefix => Object.keys(localStorage).some(key => key.startsWith(prefix)), CACHE_PREFIX)).toBe(true);
  api.denyApi();
  const beforeReload = api.calls.length;
  await active.reload();
  await expect.poll(() => active.evaluate(prefix => Object.keys(localStorage).some(key => key.startsWith(prefix)), CACHE_PREFIX)).toBe(false);
  await submit(active, '4');
  await expect(active.locator('#results-status')).toContainText('3 loaded');
  expect(api.calls).toHaveLength(beforeReload);
});

test('cancellation after IndexedDB commit removes only the abandoned revision', async ({ page, api }) => {
  await page.goto('./');
  const result = await page.evaluate(async () => {
    const { createApiClient } = await import('./js/api.js');
    const { createResourceCache } = await import('./js/storage/resource-cache.js');
    const { createIndexedDbCache } = await import('./js/storage/indexeddb-cache.js');
    const now = () => 10_000;
    const validateResource = () => true;
    const adapter = createIndexedDbCache({ now, validateResource });
    const descriptor = Object.getOwnPropertyDescriptor(IDBTransaction.prototype, 'oncomplete');
    const committed = Promise.withResolvers();
    let release;
    Object.defineProperty(IDBTransaction.prototype, 'oncomplete', {
      ...descriptor,
      set(listener) {
        descriptor.set.call(this, event => {
          if (this.mode === 'readwrite' && !release) {
            release = () => listener.call(this, event);
            committed.resolve();
          } else listener.call(this, event);
        });
      },
    });
    const cache = createResourceCache({ now, validateResource, adapter });
    const client = createApiClient({ cache, now, fetchImpl: async () => ({ ok: true, json: async () => ({ id: 1 }) }) });
    const controller = new AbortController();
    const url = 'https://pokeapi.co/api/v2/generation/1/';
    const result = client.fetchResource(url, { signal: controller.signal }).catch(error => error.name);
    try {
      await committed.promise;
      controller.abort();
      const canceled = await result;
      release();
      await cache.settled();
      return { canceled, memory: cache.peek(url), persisted: await adapter.get(url) };
    } finally {
      Object.defineProperty(IDBTransaction.prototype, 'oncomplete', descriptor);
      release?.();
      await cache.close();
    }
  });
  expect(result).toEqual({ canceled: 'AbortError', memory: null, persisted: null });
  expect(api.calls).toHaveLength(0);
});
