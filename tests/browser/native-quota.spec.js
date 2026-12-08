import { writeFile } from 'node:fs/promises';
import { test, expect, activateCache, downloadBackup, API_ROOT, CACHE_PREFIX } from './fixtures.js';
import { TEAM_PREFIX } from '../../js/storage/team-storage.js';

const date = '2026-10-30T12:00:00.000Z';
const sentinels = [
  [TEAM_PREFIX + 'quota-sentinel', JSON.stringify({
    version: 2, id: 'quota-sentinel', name: 'Existing team', members: [],
    note: 'Keep my team', searchContext: null, createdAt: date, updatedAt: date,
  })],
  ['unrelated-app:quota-sentinel', 'Keep unrelated bytes'],
  ['dexpermuter:v2:' + API_ROOT + 'generation/42/', 'Keep future cache bytes'],
];

for (const mode of ['inactive', 'memory', 'indexeddb']) {
  test(`native Chromium localStorage exhaustion and team save in ${mode} mode`, async ({ page, api, browser }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop', 'Native quota evidence uses a fresh desktop Chromium context.');
    const canary = CACHE_PREFIX + API_ROOT + 'generation/42/';
    if (mode !== 'inactive') {
      await activateCache(page, mode);
      await page.addInitScript(key => {
        if (sessionStorage.getItem('quota-canary')) return;
        sessionStorage.setItem('quota-canary', 'seeded');
        localStorage.setItem(key, '{invalid');
      }, canary);
    }
    await page.goto('./');
    if (mode !== 'inactive') {
      // The canary is the only owned key at startup. Fill after the startup scan.
      await expect.poll(() => page.evaluate(key => localStorage.getItem(key), canary)).toBeNull();
    }
    const pressure = await page.evaluate(({ sentinels, root, prefix, teamPrefix }) => {
      for (const [key, value] of sentinels) localStorage.setItem(key, value);
      const savedAt = Date.now();
      const payloadCap = 8 * 1024 * 1024;
      let payloadBytes = 0;
      let count = 0;
      let quotaReached = false;
      for (let size = 128 * 1024; size >= 32; size /= 2) {
        while (payloadBytes + size <= payloadCap) {
          const key = prefix + root + 'generation/' + (count + 100) + '/';
          const raw = JSON.stringify({ savedAt, data: { filler: 'x'.repeat(size) } });
          try {
            localStorage.setItem(key, raw);
          } catch (error) {
            if (error.name !== 'QuotaExceededError') throw error;
            quotaReached = true;
            break;
          }
          payloadBytes += size;
          count++;
        }
      }
      // Record the real team write outcomes without changing localStorage behavior.
      const set = Storage.prototype.setItem;
      window.__teamWrites = [];
      window.__restoreSetItem = () => { Storage.prototype.setItem = set; };
      Storage.prototype.setItem = function (key, value) {
        const teamWrite = this === localStorage && key.startsWith(teamPrefix);
        try {
          const result = set.call(this, key, value);
          if (teamWrite) window.__teamWrites.push('saved');
          return result;
        } catch (error) {
          if (teamWrite) window.__teamWrites.push(error.name);
          throw error;
        }
      };
      return { payloadBytes, count, quotaReached };
    }, { sentinels, root: API_ROOT, prefix: CACHE_PREFIX, teamPrefix: TEAM_PREFIX });
    expect(pressure.quotaReached).toBe(true);
    expect(pressure.count).toBeGreaterThan(0);
    let attempts;
    try {
      await page.getByRole('button', { name: 'New team', exact: true }).click();
      await expect(page.locator('#team-status')).toContainText(mode === 'inactive' ? 'not saved' : 'Saved');
      attempts = await page.evaluate(() => window.__teamWrites);
    } finally {
      await page.evaluate(() => window.__restoreSetItem());
    }
    expect(attempts).toEqual(mode === 'inactive' ? ['QuotaExceededError'] : ['QuotaExceededError', 'saved']);
    const backup = await downloadBackup(page, '#backup-current');
    expect(backup.teams).toHaveLength(1);
    const teamKey = TEAM_PREFIX + backup.teams[0].id;
    const state = await page.evaluate(({ sentinels, teamKey, prefix }) => ({
      sentinels: sentinels.map(([key]) => localStorage.getItem(key)),
      team: localStorage.getItem(teamKey),
      remaining: Object.keys(localStorage).filter(key => key.startsWith(prefix)).length,
    }), { sentinels, teamKey, prefix: CACHE_PREFIX });
    expect(state.sentinels).toEqual(sentinels.map(([, value]) => value));
    if (mode === 'inactive') {
      expect(state.team).toBeNull();
      expect(state.remaining).toBe(pressure.count);
    } else {
      expect(JSON.parse(state.team)).toEqual(backup.teams[0]);
      expect(state.remaining).toBe(0);
      await page.reload();
      const reopened = await downloadBackup(page);
      expect(reopened.teams).toContainEqual(backup.teams[0]);
    }
    expect(api.calls).toHaveLength(0);
    const path = testInfo.outputPath('native-localstorage-quota.json');
    await writeFile(path, JSON.stringify({
      browser: browser.version(), mode, ...pressure, attempts, sentinelsPreserved: true,
    }, null, 2));
    await testInfo.attach('native-localstorage-quota', { contentType: 'application/json', path });
  });
}
