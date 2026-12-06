import { StorageError, classifyStorageError } from './errors.js';

export const TEAM_PREFIX = 'dexpermuter:challenges:v1:';

/** @returns {import('./contracts.js').TeamStorage} */
export function createTeamStorage({
  getStorage = () => globalThis.localStorage,
  eventTarget = globalThis.window,
  recoverLegacyQuota,
} = {}) {
  const latest = new Map();
  const snapshots = new WeakMap();
  const listeners = new Set();

  function access(operation) {
    try {
      const storage = getStorage();
      if (!storage) throw new StorageError('unavailable');
      return operation(storage);
    } catch (error) {
      throw new StorageError(classifyStorageError(error));
    }
  }

  function revisionFor(id, raw) {
    const current = latest.get(id);
    if (current?.raw === raw) return current.revision;
    const revision = Object.freeze({});
    const snapshot = { id, raw, revision };
    snapshots.set(revision, snapshot);
    if (raw === null) latest.delete(id);
    else latest.set(id, snapshot);
    return revision;
  }

  function check(storage, id, key, expectedRevision) {
    const expected = snapshots.get(expectedRevision);
    if (!expected || expected.id !== id || storage.getItem(key) !== expected.raw) {
      throw new StorageError('conflict');
    }
  }

  function handleStorage(event) {
    const { key } = event;
    if (key !== null && !key.startsWith(TEAM_PREFIX)) return;
    try {
      if (!access(storage => storage === event.storageArea)) return;
    } catch {
      return;
    }
    const id = key === null ? null : key.slice(TEAM_PREFIX.length);
    if (id === null) latest.clear();
    else if (event.newValue === null) latest.delete(id);
    for (const listener of listeners) listener({ id });
  }

  return {
    read(id) {
      const raw = access(storage => storage.getItem(TEAM_PREFIX + id));
      return { raw, revision: revisionFor(id, raw) };
    },
    ids() {
      return access(storage => Array.from({ length: storage.length }, (_, index) => storage.key(index))
        .filter(key => key?.startsWith(TEAM_PREFIX))
        .map(key => key.slice(TEAM_PREFIX.length)));
    },
    assertRevision(id, { expectedRevision }) {
      access(storage => check(storage, id, TEAM_PREFIX + id, expectedRevision));
    },
    write(id, raw, { expectedRevision } = {}) {
      const key = TEAM_PREFIX + id;
      access(storage => {
        check(storage, id, key, expectedRevision);
        try {
          storage.setItem(key, raw);
          return;
        } catch (error) {
          if (!recoverLegacyQuota || classifyStorageError(error) !== 'quota') throw error;
          try { recoverLegacyQuota(); } catch { throw error; }
        }
        check(storage, id, key, expectedRevision);
        storage.setItem(key, raw);
      });
      return revisionFor(id, raw);
    },
    remove(id, { expectedRevision } = {}) {
      const key = TEAM_PREFIX + id;
      access(storage => {
        check(storage, id, key, expectedRevision);
        storage.removeItem(key);
      });
      latest.delete(id);
    },
    subscribe(listener) {
      if (!listeners.size) eventTarget?.addEventListener('storage', handleStorage);
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (!listeners.size) eventTarget?.removeEventListener('storage', handleStorage);
      };
    },
    close() {
      eventTarget?.removeEventListener('storage', handleStorage);
      listeners.clear();
      latest.clear();
    },
  };
}
