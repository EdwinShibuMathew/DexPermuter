import { test, expect, submit, API_ROOT, CACHE_PREFIX } from './fixtures.js';

for (const backend of ['memory', 'indexeddb']) {
  test(`explicit ${backend} integration keeps API data out of localStorage`, async ({ page, api }) => {
    await page.route('**/js/storage/config.js', route => route.fulfill({
      contentType: 'text/javascript',
      body: `export const CACHE_INTEGRATION_ENABLED = true; export const API_CACHE_BACKEND = '${backend}';`,
    }));
    await page.goto('./');
    await submit(page, '1');
    await expect(page.locator('#results-status')).toContainText('4 loaded');
    expect(await page.evaluate(prefix => Object.keys(localStorage).filter(key => key.startsWith(prefix)), CACHE_PREFIX)).toEqual([]);
    if (backend === 'indexeddb') {
      const calls = api.calls.length;
      await page.reload();
      await submit(page, '1');
      await expect(page.locator('#results-status')).toContainText('4 loaded');
      expect(api.calls).toHaveLength(calls);
    }
    expect(api.calls.every(url => typeof url === 'string')).toBe(true);
  });
}

test('active integration invokes team quota recovery', async ({ page, api }) => {
  const legacyKey = CACHE_PREFIX + API_ROOT + 'generation/42/';
  await page.route('**/js/storage/config.js', route => route.fulfill({
    contentType: 'text/javascript',
    body: "export const CACHE_INTEGRATION_ENABLED = true; export const API_CACHE_BACKEND = 'memory';",
  }));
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
