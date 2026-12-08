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
