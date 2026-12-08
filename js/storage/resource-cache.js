import { isCanonicalCacheUrl, isFreshCacheRecord as fresh, prepareCacheRecord, validRevision } from './contracts.js';
import { StorageError, storageDiagnostic } from './errors.js';

/** @import { CacheRecord, CacheWriteResult, DiagnosticCallback, PersistentCacheAdapter, ResourceCache, StorageOperation } from './contracts.js' */

const MEMORY_BYTES = 8 * 1024 * 1024;
const MEMORY_ENTRIES = 256;
const OPERATION_TIMEOUT_MS = 1000;

const abortError = () => new DOMException('The cache lookup was canceled.', 'AbortError');

/**
 * @param {object} options
 * @param {(url: string, data: object) => void | boolean} options.validateResource
 * @param {() => number} [options.now]
 * @param {PersistentCacheAdapter} [options.adapter]
 * @param {DiagnosticCallback} [options.onDiagnostic]
 * @param {number} [options.maxBytes]
 * @param {number} [options.maxEntries]
 * @param {number} [options.operationTimeoutMs]
 * @returns {ResourceCache}
 */
export function createResourceCache({
  validateResource,
  now = Date.now,
  adapter,
  onDiagnostic,
  maxBytes = MEMORY_BYTES,
  maxEntries = MEMORY_ENTRIES,
  operationTimeoutMs = OPERATION_TIMEOUT_MS,
}) {
  const memory = new Map();
  const retained = new Map();
  let leases = new WeakMap();
  const pending = new Set();
  const mutations = new Map();
  let bytes = 0;
  let nextMutation = 0;
  let persistent = adapter;
  let closed = false;
  let adapterClosePromise;
  let closePromise;
  const recoveryQueue = [];
  let drainingRecovery = false;

  function report(operation, backend, error) {
    try { onDiagnostic?.(storageDiagnostic(operation, backend, error)); } catch { /* Diagnostics are optional. */ }
  }

  const prepare = (value, url, time) => prepareCacheRecord(value, url, time, validateResource);

  function forget(url) {
    const record = memory.get(url);
    if (!record) return false;
    bytes -= record.estimatedBytes;
    return memory.delete(url);
  }

  function trim() {
    while (memory.size > maxEntries || bytes > maxBytes) {
      let oldest;
      for (const record of memory.values()) {
        if (!oldest || record.lastAccessed < oldest.lastAccessed ||
            (record.lastAccessed === oldest.lastAccessed && record.url < oldest.url)) oldest = record;
      }
      forget(oldest.url);
    }
  }

  function admit(record, time) {
    const { url, estimatedBytes } = record;
    forget(url);
    const lease = retained.get(url);
    if (lease) lease.record = record;
    if (estimatedBytes > maxBytes || maxEntries === 0) return false;
    for (const [key, existing] of memory) {
      if (!fresh(existing, time)) forget(key);
    }
    memory.set(url, record);
    bytes += estimatedBytes;
    trim();
    return memory.has(url);
  }

  function current(url, time) {
    const reusable = memory.get(url);
    if (reusable && !fresh(reusable, time)) forget(url);
    const lease = retained.get(url);
    if (lease?.record && !fresh(lease.record, time)) lease.record = null;
    return memory.get(url) ?? lease?.record ?? null;
  }

  function accessed(record, time) {
    if (record.lastAccessed === time) return record;
    // Only the serialized integer changes. Keep hot reads independent of payload size.
    const delta = String(time).length - String(record.lastAccessed).length;
    return { ...record, lastAccessed: time, estimatedBytes: record.estimatedBytes + delta };
  }

  function peek(url) {
    if (closed) return null;
    const time = now();
    const record = current(url, time);
    if (!record) return null;
    const updated = accessed(record, time);
    if (updated === record) return record;
    const lease = retained.get(url);
    if (lease) lease.record = updated;
    if (memory.has(url)) {
      bytes += updated.estimatedBytes - record.estimatedBytes;
      memory.set(url, updated);
      trim();
    }
    return updated;
  }

  function track(url, perform) {
    const state = mutations.get(url) ?? { latest: 0, pending: 0 };
    mutations.set(url, state);
    state.pending += 1;
    const followUps = [];
    const result = perform(state, task => followUps.push(task));
    const finish = async () => {
      await Promise.allSettled(followUps);
      if (--state.pending === 0) mutations.delete(url);
      pending.delete(operation);
    };
    const operation = result.then(finish, finish);
    pending.add(operation);
    return result;
  }

  function bounded(perform, signal, timeoutMs = operationTimeoutMs) {
    const controller = new AbortController();
    let timer;
    let cancel;
    const stopped = new Promise((_, reject) => {
      cancel = () => {
        reject(abortError());
        controller.abort();
      };
      signal?.addEventListener('abort', cancel, { once: true });
      timer = setTimeout(() => {
        reject(new StorageError('timeout'));
        controller.abort();
      }, timeoutMs);
    });
    const work = (async () => {
      if (signal?.aborted) throw abortError();
      return perform(controller.signal);
    })();
    if (signal?.aborted) cancel();
    return Promise.race([stopped, work]).finally(() => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
    });
  }

  /** @param {StorageOperation} operation */
  async function run(operation, perform, signal) {
    if (signal?.aborted) throw abortError();
    const backend = persistent;
    if (!backend) return undefined;
    // Include lazy open and a margin for the adapter's own phase watchdogs.
    // Writes may additionally need a separate cleanup transaction and one retry.
    const deadline = operationTimeoutMs * (operation === 'write' || operation === 'cleanup' ? 5 : 3);
    try {
      return await bounded(activeSignal => {
        if (persistent !== backend) return undefined;
        return perform(backend, activeSignal);
      }, signal, deadline);
    } catch (error) {
      if (signal?.aborted) throw abortError();
      if (persistent === backend) {
        persistent = undefined;
        void closeAdapter();
        report(operation, 'indexeddb', error);
      }
      return undefined;
    }
  }

  function touch(record) {
    return run('write', (backend, signal) =>
      backend.put(record, { ifRevision: record.revision, signal }));
  }

  function touchWarm(url) {
    const record = peek(url);
    if (record && persistent) void track(url, () => touch(record));
  }

  async function get(url, { signal } = {}) {
    if (signal?.aborted) throw abortError();
    if (closed || !isCanonicalCacheUrl(url)) return null;
    const hot = peek(url);
    if (hot) {
      if (persistent) {
        // This is a touch of the same revision. A stale hit must never reinsert it.
        void track(url, () => touch(hot));
      }
      return hot;
    }
    if (!persistent) return null;
    return track(url, async (state, followUp) => {
      const revision = state.latest;
      const value = await run('read', (backend, activeSignal) => backend.get(url, { signal: activeSignal }), signal);
      if (signal?.aborted) throw abortError();
      if (closed) return null;
      if (state.latest !== revision) return peek(url);
      if (value == null || !persistent) return peek(url);
      const time = now();
      const record = prepare(value, url, time);
      if (!record) {
        report('read', 'indexeddb', new StorageError('invalid-data'));
        if (value.url === url && validRevision(value.revision)) {
          await run('remove', (backend, activeSignal) =>
            backend.remove(url, { ifRevision: value.revision, signal: activeSignal }), signal);
        }
        if (signal?.aborted) throw abortError();
        return peek(url);
      }
      // A concurrent warm access may already have populated memory while this read ran.
      const existing = peek(url);
      if (existing) {
        if (existing.lastAccessed > record.lastAccessed || existing.revision !== record.revision) {
          followUp(touch(existing));
        }
        return existing;
      }
      const updated = accessed(record, time);
      admit(updated, time);
      if (updated !== record) followUp(touch(updated));
      return updated;
    });
  }

  function matches(record, condition) {
    return condition === undefined || (record?.revision ?? null) === condition;
  }

  async function trackConditionalMutation(state, order, operation, followUp) {
    const operations = state.conditionalMutations ??= new Set();
    const mutation = { order, operation, followUp };
    operations.add(mutation);
    try {
      return await operation;
    } finally {
      operations.delete(mutation);
    }
  }

  /** @returns {Promise<CacheWriteResult>} */
  async function put(value, { ifRevision, signal, requestSettled } = {}) {
    if (signal?.aborted) throw abortError();
    if (closed) return { status: 'skipped' };
    const time = now();
    const url = value?.url;
    const record = isCanonicalCacheUrl(url) && prepare(value, url, time);
    if (!record) {
      report('write', 'memory', new StorageError('invalid-data'));
      return { status: 'skipped' };
    }
    const previous = current(url, time);
    if (previous && !matches(previous, ifRevision)) return { status: 'skipped' };
    return track(url, async (state, followUp) => {
      const mutation = ++nextMutation;
      let admitted = false;
      let cleanup;
      const publish = () => {
        const acceptedAt = now();
        if (closed || state.latest > mutation || !fresh(record, acceptedAt)) return;
        state.latest = mutation;
        admitted = admit(record, acceptedAt);
      };

      const cancel = () => {
        if (memory.get(url)?.revision === record.revision) forget(url);
        const lease = retained.get(url);
        if (lease?.record?.revision === record.revision) lease.record = null;
        // Submit cleanup immediately so a later lookup observes it in adapter order.
        if (persistent) {
          cleanup = run('remove', (backend, activeSignal) =>
            backend.remove(url, { ifRevision: record.revision, signal: activeSignal }));
          if (!requestSettled) followUp(cleanup);
        }
      };
      signal?.addEventListener('abort', cancel, { once: true });
      const detach = () => signal?.removeEventListener('abort', cancel);
      let finishWrite = detach;
      if (requestSettled) {
        // Give the API its full settlement window after the storage write ends.
        const writeFinished = new Promise(resolve => { finishWrite = resolve; });
        const deadline = writeFinished.then(() => bounded(() => requestSettled));
        const finishRequest = () => {
          detach();
          return cleanup;
        };
        followUp(Promise.race([requestSettled, deadline]).then(finishRequest, finishRequest));
      }
      if (ifRevision === undefined) publish();
      if (!persistent) {
        if (ifRevision !== undefined && matches(previous, ifRevision)) publish();
        finishWrite();
        return { status: admitted ? 'memory' : 'skipped' };
      }
      const operation = run('write', (backend, activeSignal) =>
        backend.put(record, { ifRevision, signal: activeSignal }), signal).then(result => {
        const stored = result?.status === 'stored';
        if (ifRevision !== undefined) {
          if (stored) state.confirmedMutation = mutation;
          if (stored || (result === undefined && matches(current(url, now()), ifRevision))) {
            publish();
          }
        }
        return { status: stored ? 'stored' : admitted ? 'memory' : 'skipped' };
      }).finally(finishWrite);
      return ifRevision === undefined ? operation : trackConditionalMutation(state, mutation, operation, followUp);
    });
  }

  // undefined means persistence is unavailable; null means it did not confirm a copy.
  async function transferLegacy(record, state, isCurrent, { order, onReady, onLaterMutation }) {
    function deferToLaterMutation() {
      if (!state.conditionalMutations?.size) return false;
      const later = [...state.conditionalMutations].findLast(mutation => mutation.order > order);
      if (!later) return false;
      onLaterMutation?.(later);
      return true;
    }

    // A transfer must observe conditional mutations before submitting storage work.
    while (isCurrent() && state.conditionalMutations?.size) {
      if (deferToLaterMutation()) return null;
      await Promise.allSettled([...state.conditionalMutations].map(mutation => mutation.operation));
    }
    const start = now();
    if (!isCurrent() || !fresh(record, start)) return null;
    onReady?.(start);
    const { url } = record;
    const insert = await run('write', (backend, signal) =>
      backend.put(record, { ifRevision: null, signal }));
    if (!isCurrent()) return null;
    if (insert?.status === 'stored') return record;
    if (!insert) return undefined;
    if (deferToLaterMutation()) return null;

    const value = await run('read', (backend, signal) => backend.get(url, { signal }));
    if (!isCurrent()) return null;
    if (!persistent) return undefined;
    const time = now();
    const stored = prepare(value, url, time);
    if (!stored) return null;
    if (stored.savedAt >= record.savedAt) return stored;
    if (!fresh(record, time) || stored.revision === record.revision || deferToLaterMutation()) return null;
    const replacement = await run('write', (backend, signal) =>
      backend.put(record, { ifRevision: stored.revision, signal }));
    if (!isCurrent()) return null;
    return replacement?.status === 'stored' ? record : replacement ? null : undefined;
  }

  async function drainRecovery() {
    while (recoveryQueue.length) {
      const job = recoveryQueue.shift();
      try {
        await job.run();
        job.resolve();
      } catch (error) {
        job.reject(error);
      }
    }
    drainingRecovery = false;
  }

  function scheduleRecovery(order, run) {
    return new Promise((resolve, reject) => {
      const job = { order, run, resolve, reject };
      if (!recoveryQueue.length || recoveryQueue.at(-1).order <= order) {
        recoveryQueue.push(job);
      } else {
        const index = recoveryQueue.findIndex(queued => queued.order > order);
        recoveryQueue.splice(index, 0, job);
      }
      if (!drainingRecovery) {
        drainingRecovery = true;
        queueMicrotask(() => { void drainRecovery(); });
      }
    });
  }

  function stageLegacy(value, { transfer = true } = {}) {
    if (closed) return false;
    const time = now();
    const url = value?.url;
    const record = isCanonicalCacheUrl(url) && prepare(value, url, time);
    if (!record) return false;

    const tryAdmit = time => record.estimatedBytes <= maxBytes && maxEntries > 0 &&
      (current(url, time)?.savedAt ?? -1) < record.savedAt && admit(record, time);
    const deferAdmission = transfer && mutations.get(url)?.conditionalMutations?.size > 0;
    const admitted = !deferAdmission && tryAdmit(time);
    if (transfer && (admitted || persistent || deferAdmission)) {
      void track(url, state => {
        const order = ++nextMutation;
        if (admitted) state.latest = order;
        if (!persistent && !deferAdmission) return Promise.resolve();
        let revision = state.latest;
        const confirmed = state.confirmedMutation;
        const isCurrent = () => !closed && state.latest === revision && state.confirmedMutation === confirmed;
        async function runRecovery(order) {
          if (!persistent && !deferAdmission) return;
          const stored = await transferLegacy(record, state, isCurrent, {
            order,
            onReady(time) {
              if (deferAdmission && tryAdmit(time)) revision = state.latest = ++nextMutation;
            },
            onLaterMutation(later) {
              // Reserve at the mutation's order before later transfers can dispatch.
              later.followUp(scheduleRecovery(later.order, async () => {
                if (!isCurrent()) return;
                await later.operation;
                if (isCurrent()) await runRecovery(later.order);
              }));
            },
          });
          const readAt = now();
          if (isCurrent() && stored?.savedAt > record.savedAt &&
              fresh(stored, readAt) && current(url, readAt)?.revision === record.revision) {
            admit(stored, readAt);
          }
        }
        // Register now for settlement, but start the watchdog only at dispatch.
        return scheduleRecovery(order, () => runRecovery(order));
      });
    }
    return admitted;
  }

  async function migrateLegacy(value) {
    if (closed) return false;
    const url = value?.url;
    const record = isCanonicalCacheUrl(url) && prepare(value, url, now());
    if (!record) return false;
    return track(url, async state => {
      const order = ++nextMutation;
      const revision = state.latest;
      const confirmed = state.confirmedMutation;
      const isCurrent = () => !closed && state.latest === revision && state.confirmedMutation === confirmed;
      const stored = persistent || state.conditionalMutations?.size
        ? await transferLegacy(record, state, isCurrent, { order }) : undefined;
      if (!isCurrent()) return false;
      const time = now();
      const existing = current(url, time);
      if (stored) {
        // A synchronous bridge may have warmed memory with the older legacy copy.
        if (existing && stored.savedAt > existing.savedAt && fresh(stored, time)) admit(stored, time);
        return true;
      }
      if (stored === null) return false;
      if (existing && existing.savedAt >= record.savedAt) return memory.has(url);
      return fresh(record, time) && record.estimatedBytes <= maxBytes &&
        maxEntries > 0 && admit(record, time);
    });
  }

  async function remove(url, { ifRevision } = {}) {
    if (closed || !isCanonicalCacheUrl(url)) return false;
    const previous = current(url, now());
    if (previous && !matches(previous, ifRevision)) return false;
    return track(url, async (state, followUp) => {
      const mutation = ++nextMutation;
      let deleted = false;
      const discard = () => {
        if (closed || state.latest > mutation) return;
        state.latest = mutation;
        deleted = forget(url);
        const lease = retained.get(url);
        if (lease?.record) {
          lease.record = null;
          deleted = true;
        }
      };
      if (ifRevision === undefined) discard();
      if (!persistent) {
        if (ifRevision !== undefined && matches(previous, ifRevision)) discard();
        return deleted;
      }
      const operation = run('remove', (backend, signal) =>
        backend.remove(url, { ifRevision, signal })).then(result => {
        if (ifRevision !== undefined) {
          if (result === true) state.confirmedMutation = mutation;
          if (result === true || (result === undefined && matches(current(url, now()), ifRevision))) discard();
        }
        return result === true || deleted;
      });
      return ifRevision === undefined ? operation : trackConditionalMutation(state, mutation, operation, followUp);
    });
  }

  function retain(urls) {
    const token = {};
    if (closed) return token;
    const keys = new Set(urls.filter(isCanonicalCacheUrl));
    const time = now();
    leases.set(token, keys);
    for (const url of keys) {
      const lease = retained.get(url) ?? { count: 0, record: current(url, time) };
      lease.count += 1;
      retained.set(url, lease);
    }
    return token;
  }

  function release(token) {
    const keys = leases.get(token);
    if (!keys || closed) return;
    leases.delete(token);
    for (const url of keys) {
      const lease = retained.get(url);
      if (--lease.count === 0) retained.delete(url);
    }
  }

  async function settled() {
    if (closePromise) return closePromise;
    const snapshot = [...pending];
    if (persistent) snapshot.push(run('cleanup', backend => backend.settled()));
    if (adapterClosePromise) snapshot.push(adapterClosePromise);
    await Promise.allSettled(snapshot);
  }

  function closeAdapter() {
    if (adapter && !adapterClosePromise) {
      adapterClosePromise = bounded(() => adapter.close()).catch(error => report('close', 'indexeddb', error));
    }
    return adapterClosePromise;
  }

  function close() {
    if (closePromise) return closePromise;
    closed = true;
    persistent = undefined;
    memory.clear();
    retained.clear();
    leases = new WeakMap();
    bytes = 0;
    closePromise = Promise.allSettled([...pending]).then(closeAdapter);
    return closePromise;
  }

  return { peek, get, put, touchWarm, stageLegacy, migrateLegacy, remove, retain, release, settled, close };
}
