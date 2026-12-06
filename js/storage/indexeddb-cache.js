import { CACHE_TTL_MS, estimateRecordBytes, isCanonicalCacheUrl, isFreshCacheRecord, prepareCacheRecord } from './contracts.js';
import { classifyStorageError, StorageError, storageDiagnostic } from './errors.js';

/** @import { PersistentCacheAdapter } from './contracts.js' */

const NAME = 'dexpermuter-api-cache';
const VERSION = 1;
const RESPONSES = 'responses';
const METADATA = 'metadata';
const TOTALS = 'totals';
const EXPIRY = 'expiresAt';
const RECENCY = 'lastAccessedUrl';
const MAX_REPAIR_ROWS = 1024;
const MAX_BYTES = 32 * 1024 * 1024;
const MAX_ENTRIES = 512;
const PHASE_TIMEOUT_MS = 1000;

const skipped = () => ({ status: 'skipped' });
const abortError = () => new DOMException('The cache operation was canceled.', 'AbortError');
const storageError = error => new StorageError(classifyStorageError(error));

class QuotaRollback extends StorageError {
  constructor() { super('quota'); }
}

function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function scan(request, visit) {
  return new Promise((resolve, reject) => {
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const cursor = request.result;
      try {
        if (cursor && visit(cursor) !== false) cursor.continue();
        else resolve();
      } catch (error) {
        reject(error);
      }
    };
  });
}

// Keep one caller's cancellation independent of a shared open or preceding operation.
function waitFor(promise, signal) {
  return new Promise((resolve, reject) => {
    const removed = () => signal.removeEventListener('abort', cancel);
    const cancel = () => { removed(); reject(signal.reason); };
    if (signal.aborted) cancel();
    else signal.addEventListener('abort', cancel, { once: true });
    promise.then(
      value => { removed(); resolve(value); },
      error => { removed(); reject(error); },
    );
  });
}

function adjust(totals, record, direction) {
  if (!Number.isSafeInteger(record.estimatedBytes) || record.estimatedBytes < 128) {
    throw new StorageError('invalid-data');
  }
  totals.entries += direction;
  totals.estimatedBytes += direction * record.estimatedBytes;
  if (totals.entries < 0 || !Number.isSafeInteger(totals.estimatedBytes) ||
      totals.estimatedBytes < totals.entries * 128 ||
      (totals.entries === 0 && totals.estimatedBytes !== 0)) throw new StorageError('invalid-data');
}

/**
 * @param {object} options
 * @param {() => IDBFactory | undefined} [options.getIndexedDB]
 * @param {(url: string, data: object) => void | boolean} options.validateResource
 * @param {() => number} [options.now]
 * @param {import('./contracts.js').DiagnosticCallback} [options.onDiagnostic]
 * @param {number} [options.maxBytes]
 * @param {number} [options.maxEntries]
 * @param {number} [options.phaseTimeoutMs]
 * @returns {PersistentCacheAdapter}
 */
export function createIndexedDbCache({
  getIndexedDB = () => globalThis.indexedDB,
  validateResource,
  now = Date.now,
  onDiagnostic,
  maxBytes = MAX_BYTES,
  maxEntries = MAX_ENTRIES,
  phaseTimeoutMs = PHASE_TIMEOUT_MS,
}) {
  const pending = new Set();
  const byUrl = new Map();
  const active = new Set();
  let db;
  let opening;
  let abandonOpen;
  let failed;
  let closed = false;
  let closePromise;
  let audit = 1;
  let audited = 0;

  const prepare = (value, url, time) =>
    isCanonicalCacheUrl(url) && prepareCacheRecord(value, url, time, validateResource);

  function report(operation, error) {
    try { onDiagnostic?.(storageDiagnostic(operation, 'indexeddb', error)); } catch { /* Optional diagnostics. */ }
  }

  function disconnect(reason) {
    abandonOpen?.(reason);
    for (const controller of active) controller.abort(reason);
    db?.close();
    db = undefined;
  }

  function disable(error, operation) {
    if (!closed && !failed) {
      failed = storageError(error);
      disconnect(failed);
      report(operation, failed);
    }
    return failed ?? storageError(error);
  }

  function open() {
    if (db) return Promise.resolve(db);
    if (opening) return opening;
    opening = new Promise((resolve, reject) => {
      let abandoned = false;
      let request;
      const timer = setTimeout(() => abandon(new StorageError('timeout')), phaseTimeoutMs);
      function finish() {
        clearTimeout(timer);
        abandonOpen = undefined;
      }
      function abandon(error) {
        if (abandoned) return;
        abandoned = true;
        try { request?.transaction?.abort(); } catch { /* The upgrade already finished. */ }
        finish();
        reject(error);
      }
      abandonOpen = abandon;
      try {
        const factory = getIndexedDB();
        if (!factory) throw new StorageError('unavailable');
        request = factory.open(NAME, VERSION);
      } catch (error) {
        abandon(error);
        return;
      }
      request.onblocked = () => abandon(new StorageError('access-blocked'));
      request.onerror = () => abandon(request.error);
      request.onupgradeneeded = () => {
        if (abandoned) {
          request.transaction.abort();
          return;
        }
        try {
          const responses = request.result.createObjectStore(RESPONSES, { keyPath: 'url' });
          responses.createIndex(EXPIRY, EXPIRY);
          responses.createIndex(RECENCY, ['lastAccessed', 'url']);
          request.result.createObjectStore(METADATA).put({ entries: 0, estimatedBytes: 0 }, TOTALS);
        } catch (error) {
          abandon(error);
        }
      };
      request.onsuccess = () => {
        const connection = request.result;
        if (abandoned || closed || failed) {
          connection.close();
          return;
        }
        finish();
        db = connection;
        db.onversionchange = () => disable(new StorageError('version'), 'open');
        db.onclose = () => disable(new StorageError('unavailable'), 'open');
        resolve(db);
      };
    }).catch(error => {
      if (closed) throw error;
      throw disable(error, 'open');
    });
    return opening;
  }

  async function transaction(connection, mode, signal, work) {
    signal.throwIfAborted();
    const tx = connection.transaction(mode === 'readonly' ? [RESPONSES] : [RESPONSES, METADATA], mode);
    let cause;
    function abort(error) {
      try {
        tx.abort();
        cause ??= error;
      } catch { /* A completed transaction cannot be rolled back. */ }
    }
    let stop;
    const stopped = new Promise((_, reject) => {
      stop = error => {
        abort(error);
        reject(error);
      };
    });
    const cancel = () => stop(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(() => stop(new StorageError('timeout')), phaseTimeoutMs);
    const completion = new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onerror = event => { cause ??= event.target.error; };
      tx.onabort = () => {
        const error = cause ?? tx.error ?? new StorageError('aborted');
        reject(classifyStorageError(error) === 'quota' ? new QuotaRollback() : error);
      };
    });
    // Transaction work awaits only requests belonging to this transaction.
    const result = (async () => work(tx))().catch(error => {
      cause ??= error;
      abort(error);
      throw error;
    });
    const outcome = result.then(value => ({ ok: true, value }), error => ({ ok: false, error }));
    try {
      // Only a terminal event can confirm commit or qualify an abort for recovery.
      const settled = await Promise.race([completion.then(() => outcome), stopped]);
      if (!settled.ok) throw settled.error;
      return settled.value;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
    }
  }

  function enqueue(url, operation, signal, work) {
    const controller = new AbortController();
    const cancel = () => controller.abort(abortError());
    if (signal?.aborted) cancel();
    signal?.addEventListener('abort', cancel, { once: true });
    active.add(controller);
    const timer = setTimeout(() => controller.abort(new StorageError('timeout')),
      phaseTimeoutMs * (operation === 'write' ? 5 : 3));
    const previous = byUrl.get(url);
    const result = (async () => {
      try {
        if (previous) await waitFor(previous, controller.signal);
        controller.signal.throwIfAborted();
        const connection = await waitFor(open(), controller.signal);
        return await work(connection, controller.signal);
      } catch (error) {
        if (signal?.aborted || closed) throw abortError();
        throw disable(error, operation);
      }
    })();
    // A canceled waiter cannot let a later operation pass an earlier running one.
    const queued = Promise.allSettled(previous ? [previous, result] : [result]).then(() => {
      if (byUrl.get(url) === queued) byUrl.delete(url);
    });
    byUrl.set(url, queued);
    pending.add(result);
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      active.delete(controller);
      pending.delete(result);
    };
    void result.then(finish, finish);
    return result;
  }

  async function rebuild(store, time) {
    const totals = { entries: 0, estimatedBytes: 0 };
    let rows = 0;
    await scan(store.openCursor(), cursor => {
      if (++rows > MAX_REPAIR_ROWS) throw new StorageError('invalid-data');
      const record = prepare(cursor.value, cursor.primaryKey, time);
      if (!record) {
        cursor.delete();
        return;
      }
      if (cursor.value.estimatedBytes !== record.estimatedBytes) cursor.update(record);
      adjust(totals, record, 1);
    });
    if (totals.entries > maxEntries || totals.estimatedBytes > maxBytes) {
      await scan(store.index(RECENCY).openCursor(), cursor => {
        adjust(totals, cursor.value, -1);
        cursor.delete();
        return totals.entries > maxEntries || totals.estimatedBytes > maxBytes;
      });
    }
    return totals;
  }

  async function prune(store, time, totals) {
    const remove = cursor => {
      adjust(totals, cursor.value, -1);
      cursor.delete();
    };
    const expires = store.index(EXPIRY);
    await scan(expires.openCursor(IDBKeyRange.upperBound(time)), remove);
    await scan(expires.openCursor(IDBKeyRange.lowerBound(time + CACHE_TTL_MS, true)), remove);
    await scan(store.index(RECENCY).openCursor(IDBKeyRange.lowerBound([time + 1])), remove);
  }

  async function mutate(connection, signal, url, change, canChange) {
    const generation = audit;
    let accounted = false;
    const value = await transaction(connection, 'readwrite', signal, async tx => {
      const store = tx.objectStore(RESPONSES);
      const metadata = tx.objectStore(METADATA);
      let current = await requestResult(store.get(url));
      const time = now();
      const checked = current && prepare(current, url, time);
      if (canChange && !canChange(checked, time)) return false;
      const saved = await requestResult(metadata.get(TOTALS));
      const count = await requestResult(store.count());
      let totals;
      if (canChange || audited < generation || !saved || saved.entries !== count ||
          !Number.isSafeInteger(saved.estimatedBytes) || saved.estimatedBytes < count * 128 ||
          (count === 0 && saved.estimatedBytes !== 0) || saved.estimatedBytes > maxBytes ||
          count > maxEntries || (current && (!checked || checked.estimatedBytes !== current.estimatedBytes))) {
        totals = await rebuild(store, time);
        current = await requestResult(store.get(url));
      } else {
        totals = saved;
        try {
          await prune(store, time, totals);
        } catch (error) {
          if (!(error instanceof StorageError) || error.category !== 'invalid-data') throw error;
          totals = await rebuild(store, time);
          current = await requestResult(store.get(url));
        }
      }
      const result = await change(store, totals, time, current);
      metadata.put(totals, TOTALS);
      accounted = true;
      return result;
    });
    if (accounted) audited = Math.max(audited, generation);
    return value;
  }

  async function fit(store, totals, proposed, previous) {
    const next = { ...totals };
    if (previous) adjust(next, previous, -1);
    adjust(next, proposed, 1);
    const within = () => next.entries <= maxEntries && next.estimatedBytes <= maxBytes;
    const victims = [];
    if (!within()) {
      await scan(store.index(RECENCY).openCursor(), cursor => {
        if (cursor.primaryKey === proposed.url) return;
        const [access, url] = cursor.key;
        if (access > proposed.lastAccessed || (access === proposed.lastAccessed && url > proposed.url)) return false;
        adjust(next, cursor.value, -1);
        victims.push(cursor.primaryKey);
        return !within();
      });
    }
    if (!within()) return false;
    for (const url of victims) store.delete(url);
    store.put(proposed);
    Object.assign(totals, next);
    return true;
  }

  function reclaim(connection, signal, record, canWrite) {
    // Reconcile and prune again in the separate cleanup transaction.
    return mutate(connection, signal, record.url, async (store, totals) => {
      let freed = 0;
      await scan(store.index(RECENCY).openCursor(), cursor => {
        if (cursor.primaryKey === record.url) return;
        adjust(totals, cursor.value, -1);
        freed += cursor.value.estimatedBytes;
        cursor.delete();
        return freed < record.estimatedBytes;
      });
      return true;
    }, canWrite);
  }

  async function get(url, { signal } = {}) {
    if (signal?.aborted) throw abortError();
    if (closed || !isCanonicalCacheUrl(url)) return null;
    if (failed) throw failed;
    return enqueue(url, 'read', signal, (connection, activeSignal) =>
      transaction(connection, 'readonly', activeSignal, async tx => {
        const value = await requestResult(tx.objectStore(RESPONSES).get(url));
        const record = prepare(value, url, now());
        if (value && (!record || record.estimatedBytes !== value.estimatedBytes)) audit += 1;
        return record || null;
      }));
  }

  async function put(value, { ifRevision, signal } = {}) {
    if (signal?.aborted) throw abortError();
    if (closed) return skipped();
    if (failed) throw failed;
    const record = prepare(value, value?.url, now());
    if (!record || record.estimatedBytes > maxBytes || maxEntries === 0) return skipped();
    return enqueue(record.url, 'write', signal, async (connection, activeSignal) => {
      const canWrite = (previous, time) => isFreshCacheRecord(record, time) &&
        (ifRevision === undefined || ifRevision === (previous?.revision ?? null)) &&
        (!previous || previous.savedAt <= record.savedAt);
      const attempt = () => mutate(connection, activeSignal, record.url, async (store, totals, time, previous) => {
        if (!canWrite(previous, time)) return skipped();
        let proposed = record;
        if (ifRevision === record.revision) {
          if (record.lastAccessed <= previous.lastAccessed) return { status: 'stored' };
          proposed = { ...previous, lastAccessed: record.lastAccessed };
          proposed.estimatedBytes = estimateRecordBytes(proposed);
        }
        return await fit(store, totals, proposed, previous) ? { status: 'stored' } : skipped();
      });
      try {
        return await attempt();
      } catch (error) {
        if (!(error instanceof QuotaRollback)) throw error;
        activeSignal.throwIfAborted();
        report('write', error);
        if (!await reclaim(connection, activeSignal, record, canWrite)) return skipped();
        activeSignal.throwIfAborted();
        return attempt();
      }
    });
  }

  async function remove(url, { ifRevision, signal } = {}) {
    if (signal?.aborted) throw abortError();
    if (closed || !isCanonicalCacheUrl(url)) return false;
    if (failed) throw failed;
    return enqueue(url, 'remove', signal, (connection, activeSignal) =>
      mutate(connection, activeSignal, url, (store, totals, _time, previous) => {
        if (!previous || (ifRevision !== undefined && ifRevision !== previous.revision)) return false;
        adjust(totals, previous, -1);
        store.delete(url);
        return true;
      }));
  }

  async function settled() {
    await Promise.allSettled([...pending]);
  }

  function close() {
    if (!closePromise) {
      closed = true;
      disconnect(abortError());
      closePromise = settled();
    }
    return closePromise;
  }

  return { get, put, remove, settled, close };
}
