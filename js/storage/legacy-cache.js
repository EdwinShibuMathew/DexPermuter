import { CACHE_TTL_MS, LEGACY_CACHE_PREFIX, legacyCacheUrl, isCanonicalCacheUrl, prepareCacheRecord } from './contracts.js';
import { StorageError, storageDiagnostic } from './errors.js';

const BATCH_SIZE = 16;
const yieldToPage = () => new Promise(resolve => setTimeout(resolve, 0));

/** Explicitly invoked by the composition layer. Constructing it performs no I/O. */
export function createLegacyCache({
  cache,
  validateResource,
  getStorage = () => globalThis.localStorage,
  now = Date.now,
  createRevision = () => globalThis.crypto.randomUUID(),
  yieldTask = yieldToPage,
  signal,
  onDiagnostic,
}) {
  let migration;

  function access(operation, work) {
    try {
      return work();
    } catch (error) {
      try { onDiagnostic?.(storageDiagnostic(operation, 'localstorage', error)); } catch { /* Optional diagnostics. */ }
      return undefined;
    }
  }

  function storage() {
    const backend = getStorage();
    if (!backend) throw new StorageError('unavailable');
    return backend;
  }

  function ownedKeys(backend) {
    return Array.from({ length: backend.length }, (_, index) => {
      const key = backend.key(index);
      return { key, url: legacyCacheUrl(key) };
    }).filter(({ url }) => url !== null);
  }

  function decode(raw, url) {
    let entry;
    try { entry = JSON.parse(raw); } catch { return null; }
    const savedAt = entry?.savedAt;
    if (!Number.isSafeInteger(savedAt)) return null;
    return prepareCacheRecord({
      url,
      data: entry.data,
      schemaVersion: 1,
      revision: createRevision(),
      savedAt,
      expiresAt: savedAt + CACHE_TTL_MS,
      lastAccessed: savedAt,
    }, url, now(), validateResource);
  }

  function capture(operation, backend, key, url) {
    return access(operation, () => {
      const raw = backend.getItem(key);
      return raw === null ? null : { raw, record: decode(raw, url) };
    });
  }

  function removeIfUnchanged(operation, backend, key, raw) {
    access(operation, () => {
      if (backend.getItem(key) === raw) backend.removeItem(key);
    });
  }

  async function sweep() {
    await yieldTask();
    if (signal?.aborted) return;
    const backend = access('migrate', storage);
    const keys = backend && access('migrate', () => ownedKeys(backend));
    if (!keys) return;
    for (let index = 0; index < keys.length; index += 1) {
      if (index && index % BATCH_SIZE === 0) await yieldTask();
      if (signal?.aborted) return;
      const { key, url } = keys[index];
      const entry = capture('migrate', backend, key, url);
      if (!entry) continue;
      const confirmed = !entry.record || await cache.migrateLegacy(entry.record);
      if (signal?.aborted) return;
      if (confirmed) removeIfUnchanged('migrate', backend, key, entry.raw);
    }
  }

  function migrate() {
    migration ??= Promise.resolve().then(sweep).finally(() => { migration = undefined; });
    return migration;
  }

  function promote(url) {
    if (!migration || signal?.aborted || !isCanonicalCacheUrl(url)) return null;
    const existing = cache.peek(url);
    if (existing) return existing;
    const backend = access('migrate', storage);
    if (!backend) return null;
    const entry = capture('migrate', backend, LEGACY_CACHE_PREFIX + url, url);
    if (!entry?.record) return null;
    cache.stageLegacy(entry.record, { transfer: false });
    return cache.peek(url);
  }

  function recoverQuota() {
    const backend = access('recover', storage);
    const keys = backend && access('recover', () => ownedKeys(backend));
    for (const { key, url } of keys ?? []) {
      const entry = capture('recover', backend, key, url);
      if (!entry) continue;
      if (entry.record && !cache.stageLegacy(entry.record)) {
        // A bridge hit may have staged this URL without queuing a transfer.
        const existing = cache.peek(url);
        if (existing?.savedAt >= entry.record.savedAt) void cache.migrateLegacy(entry.record);
      }
      removeIfUnchanged('recover', backend, key, entry.raw);
    }
  }

  return { migrate, promote, recoverQuota };
}
