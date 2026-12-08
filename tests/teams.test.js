import test from 'node:test';
import assert from 'node:assert/strict';
import { MAX_BACKUP_BYTES, createTeamRepository, validateTeam } from '../js/teams.js';
import { TEAM_PREFIX, createTeamStorage } from '../js/storage/team-storage.js';
import { createApiClient, createCompatibilityCache } from '../js/api.js';

function setup(options = {}) {
  const values = new Map();
  const storage = {
    get length() { return values.size; },
    key: index => [...values.keys()][index] ?? null,
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key),
  };
  let sequence = 0;
  let time = 1000;
  const adapter = createTeamStorage({ getStorage: () => storage, ...options });
  const store = createTeamRepository({ adapter, now: () => time, createId: () => `test-${++sequence}` });
  return { store, storage, values, advance: () => { time += 1000; } };
}

function saveNew(store, draft) {
  const { record, revision } = store.load(draft.id);
  assert.equal(record, null);
  return store.save(draft, { expectedRevision: revision }).record;
}

test('saves independent teams and preserves member order without mutating resources', () => {
  const { store, advance } = setup();
  const first = saveNew(store, store.create(' Episode one '));
  advance();
  saveNew(store, store.create('Episode two'));
  assert.deepEqual(store.list().teams.map(record => record.name), ['Episode two', 'Episode one']);
  const original = store.load(first.id).revision;
  first.members = [{ number: 1000, name: null }, { number: 1, name: null }];
  first.note = 'Pick the spooky one.\nCheck abilities.';
  advance();
  const { record: updated } = store.save(first, { expectedRevision: original });
  assert.deepEqual(updated.members.map(member => member.number), [1000, 1]);
  assert.equal(store.list().teams[0].id, first.id);
  updated.note = 'Mutated outside the store';
  assert.equal(store.list().teams[0].note, first.note);
});

test('records persist across store instances and have no API-cache expiry', () => {
  const { store, storage } = setup();
  const record = saveNew(store, store.create());
  const later = createTeamRepository({ adapter: createTeamStorage({ getStorage: () => storage }), now: () => Date.now() + 365 * 86400000 });
  assert.deepEqual(later.list().teams, [record]);
});

test('validates member numbers, uniqueness, names, notes, versions, IDs, and dates', () => {
  const { store } = setup();
  const original = store.create();
  for (const change of [
    { searchContext: 0 }, { searchContext: 1026 }, { searchContext: '1' },
    { members: [2] }, { members: [{ number: 1 }, { number: 1 }] }, { members: ['1'] },
    { members: null }, { members: [{ number: 0 }] }, { members: [{ number: 1026 }] },
    { members: [{ number: 1, name: {} }] }, { members: [{ number: 1, name: 'x'.repeat(201) }] },
    { name: ' ' }, { name: 'x'.repeat(81) },
    { note: 'x'.repeat(1001) }, { note: null }, { version: 3 },
    { id: '../other' }, { createdAt: 'bad date' }, { updatedAt: new Date(0).toISOString() },
  ]) assert.throws(() => store.save({ ...original, ...change }), JSON.stringify(change));
  assert.equal(store.list().teams.length, 0);
  assert.deepEqual(validateTeam({ ...original, members: [{ number: 1000 }, { number: 1 }], ignored: 'discard' }).members.map(member => member.number), [1000, 1]);
  assert.equal('ignored' in validateTeam({ ...original, ignored: true }), false);
});

function legacy(id = 'legacy') {
  return { version: 1, id, name: 'Challenge from my stream', startingNumber: 12,
    selectedNumbers: [210, 12, 102], note: 'Keep my original note.',
    createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-02T00:00:00.000Z' };
}

test('legacy reads and exports convert without rewriting original records', () => {
  const { store, values } = setup();
  const original = legacy();
  const raw = JSON.stringify(original);
  values.set(TEAM_PREFIX + original.id, raw);
  const team = store.list().teams[0];
  assert.deepEqual(team, {
    version: 2, id: original.id, name: original.name, note: original.note,
    members: [12, 102, 210].map(number => ({ number, name: null })), searchContext: 12,
    createdAt: original.createdAt, updatedAt: original.updatedAt,
  });
  assert.equal(values.get(TEAM_PREFIX + team.id), raw);
  assert.deepEqual(JSON.parse(store.exportBackup()), { version: 2, teams: [team] });
  assert.equal(values.get(TEAM_PREFIX + team.id), raw);
  const { record: updated } = store.save({ ...team, members: [...team.members, { number: 4 }] }, { expectedRevision: store.load(team.id).revision });
  assert.equal(JSON.parse(values.get(TEAM_PREFIX + team.id)).version, 2);
  assert.deepEqual(updated.members.map(member => member.number), [12, 102, 210, 4]);
});

test('legacy imports skip equivalent converted teams and preserve conflicts as copies', async () => {
  const { store, storage } = setup();
  const backup = JSON.stringify({ version: 1, challenges: [legacy()] });
  assert.equal((await store.importBackup(backup)).imported, 1);
  assert.equal((await store.importBackup(backup)).skipped, 1);
  const old = store.list().teams[0];
  store.save({ ...old, note: 'Changed in the new app' }, { expectedRevision: store.load(old.id).revision });
  assert.equal((await store.importBackup(backup)).imported, 1);
  assert.deepEqual(store.list().teams.map(team => team.note).sort(), ['Changed in the new app', legacy().note].sort());
  assert.equal(storage.length, 2);
});

test('legacy validation still rejects invalid permutations before any import writes', async () => {
  const { store, values } = setup();
  await assert.rejects(store.importBackup(JSON.stringify({ version: 1, challenges: [legacy(), { ...legacy('bad'), selectedNumbers: [4] }] })), /valid permutations/);
  assert.equal(values.size, 0);
  await assert.rejects(store.importBackup(JSON.stringify({ version: 2, teams: [legacy()] })), /format or version/);
});

test('mixed stored versions support ordered teams larger than six and repeated restores', async () => {
  const { store, values } = setup();
  values.set(TEAM_PREFIX + 'legacy', JSON.stringify(legacy()));
  const numbers = [1025, 4, 1, 12, 34, 6, 98, 500];
  const team = saveNew(store, { ...store.create(), members: numbers.map(number => ({ number, name: null })) });
  assert.deepEqual(store.list().teams.find(item => item.id === team.id).members.map(member => member.number), numbers);
  assert.equal(store.list().teams.length, 2);
  const target = setup();
  assert.equal((await target.store.importBackup(store.exportBackup())).imported, 2);
  assert.equal((await target.store.importBackup(store.exportBackup())).skipped, 2);
  assert.deepEqual(target.store.list().teams.find(item => item.id === team.id).members, team.members);
});

test('library capacity failures retain saved data and allow a standalone recovery export', () => {
  const { store, values } = setup();
  const base = { ...store.create(), note: 'é'.repeat(1000) };
  // Seed a readable library at its byte boundary without thousands of writes.
  const records = [];
  while (Buffer.byteLength(JSON.stringify({ version: 2, teams: records }, null, 2)) < MAX_BACKUP_BYTES - 2600) {
    const record = { ...base, id: `full-${records.length}` };
    records.push(record);
    values.set(TEAM_PREFIX + record.id, JSON.stringify(record));
  }
  const draft = { ...store.create('Recovery'), members: Array.from({ length: 100 }, (_, index) => ({ number: index + 1, name: null })) };
  const before = new Map(values);
  assert.ok(JSON.stringify({ version: 2, teams: [...records, draft] }, null, 2).length < MAX_BACKUP_BYTES);
  assert.throws(() => saveNew(store, draft), { category: 'library-full' });
  assert.deepEqual(values, before);
  assert.deepEqual(JSON.parse(store.exportBackup(draft, { onlyCurrent: true })).teams, [draft]);

  const saved = records[0];
  const oversized = { ...draft, id: saved.id, note: saved.note };
  const stale = store.load(saved.id).revision;
  const remote = JSON.stringify({ ...saved, name: 'Edited in another tab' });
  values.set(TEAM_PREFIX + saved.id, remote);
  assert.throws(() => store.save(oversized, { expectedRevision: stale }), { category: 'conflict' });
  const current = store.load(saved.id).revision;
  assert.throws(() => store.save(oversized, { expectedRevision: current }), { category: 'library-full' });
  assert.equal(values.get(TEAM_PREFIX + saved.id), remote);
});

test('unreadable and future records remain untouched alongside readable records', () => {
  const { store, values } = setup();
  const good = saveNew(store, store.create());
  values.set(TEAM_PREFIX + 'corrupt', '{');
  values.set(TEAM_PREFIX + 'future', JSON.stringify({ ...good, id: 'future', version: 3 }));
  values.set(TEAM_PREFIX + 'wrong-id', JSON.stringify(good));
  values.set('other-app', 'preserve');
  const before = new Map(values);
  assert.deepEqual(store.list(), { teams: [good], unreadable: 3, unavailable: false });
  assert.deepEqual(JSON.parse(store.exportBackup()).teams, [good]);
  assert.deepEqual(values, before);
});

test('blocked storage and quota failures never report a successful write', () => {
  const absent = setup({ getStorage: () => null });
  const draft = absent.store.create();
  assert.equal(absent.store.list().unavailable, true);
  assert.throws(() => absent.store.save(draft), { category: 'unavailable' });
  assert.throws(() => absent.store.exportBackup(draft), { category: 'unavailable' });
  assert.deepEqual(JSON.parse(absent.store.exportBackup(draft, { onlyCurrent: true })).teams, [draft]);
  const { store, storage } = setup();
  const record = saveNew(store, store.create());
  const revision = store.load(record.id).revision;
  storage.setItem = () => { throw new DOMException('Full', 'QuotaExceededError'); };
  const edited = { ...record, note: 'Still recoverable' };
  assert.throws(() => store.save(edited, { expectedRevision: revision }), { category: 'quota' });
  assert.deepEqual(store.load(record.id), { record, revision });
  assert.equal(JSON.parse(store.exportBackup(edited)).teams[0].note, 'Still recoverable');
});

test('optimistic checks protect other-tab updates and deletions', () => {
  const { store, values } = setup();
  const record = saveNew(store, store.create());
  const revision = store.load(record.id).revision;
  values.set(TEAM_PREFIX + record.id, JSON.stringify({ ...record, note: 'Another tab' }));
  assert.throws(() => store.save({ ...record, note: 'Stale tab' }, { expectedRevision: revision }), { category: 'conflict' });
  assert.throws(() => store.remove(record.id, { expectedRevision: revision }), { category: 'conflict' });
  values.delete(TEAM_PREFIX + record.id);
  assert.throws(() => store.save(record, { expectedRevision: revision }), { category: 'conflict' });
  assert.equal(values.size, 0);
});

test('backups round trip, skip matching IDs, and import ID conflicts as copies', async () => {
  const first = setup();
  const saved = saveNew(first.store, { ...first.store.create('My run'), members: [{ number: 10, name: null }], note: 'Episode 3' });
  const text = first.store.exportBackup();
  const other = setup();
  assert.deepEqual(await other.store.importBackup(text), { imported: 1, skipped: 0, failed: 0, errors: [] });
  assert.equal(other.store.list().teams[0].note, saved.note);
  assert.equal((await other.store.importBackup(text)).skipped, 1);
  // Inject IDs from a different device; its generator must make a fresh ID.
  const conflicting = JSON.parse(text);
  conflicting.teams[0].note = 'Different edits';
  const copyStore = createTeamRepository({ adapter: createTeamStorage({ getStorage: () => other.storage }), now: () => 2000, createId: () => 'import-copy' });
  assert.equal((await copyStore.importBackup(JSON.stringify(conflicting))).imported, 1);
  assert.equal(copyStore.list().teams.length, 2);
  assert.equal(copyStore.load(saved.id).record.note, 'Episode 3');
  assert.equal(copyStore.load('import-copy').record.note, 'Different edits');
});

test('a conflicting unreadable ID is preserved when a valid copy is restored', async () => {
  const { store, values } = setup();
  const record = { ...store.create(), id: 'broken' };
  values.set(TEAM_PREFIX + record.id, 'not-json');
  assert.equal((await store.importBackup(JSON.stringify({ version: 2, teams: [record] }))).imported, 1);
  assert.equal(values.get(TEAM_PREFIX + record.id), 'not-json');
  assert.equal(store.list().unreadable, 1);
});

test('backup validation rejects the entire malformed file before writing', async () => {
  const { store, values } = setup();
  const valid = store.create();
  for (const text of [
    'not json', 'null', JSON.stringify({ version: 3, teams: [] }),
    JSON.stringify({ version: 2, teams: [valid, { ...valid, id: 'different', members: [2] }] }),
    JSON.stringify({ version: 2, teams: [valid, valid] }), ' '.repeat(MAX_BACKUP_BYTES + 1),
  ]) {
    await assert.rejects(store.importBackup(text));
    assert.equal(values.size, 0);
  }
});

test('partial import reports failed records and preserves previous successes', async () => {
  const { store, storage, values } = setup();
  const records = [store.create('First'), store.create('Second')];
  const set = storage.setItem;
  storage.setItem = (key, value) => {
    if (values.size >= 1) throw new Error('Quota exhausted');
    set(key, value);
  };
  const report = await store.importBackup(JSON.stringify({ version: 2, teams: records }));
  assert.equal(report.imported, 1);
  assert.equal(report.failed, 1);
  assert.match(report.errors[0], /Second/);
  assert.deepEqual(store.list().teams.map(record => record.name), ['First']);
});

test('restore yields between batches and honors intervening library changes', async () => {
  const { store, storage, values } = setup();
  const teams = Array.from({ length: 21 }, () => store.create());
  const members = Array.from({ length: 1025 }, (_, index) => ({ number: index + 1, name: 'é'.repeat(200) }));
  let remote;
  let beforeYield;
  const restoring = createTeamRepository({
    adapter: createTeamStorage({ getStorage: () => storage }),
    createId: () => 'restore-copy',
    async yieldRestore() {
      if (remote) return;
      beforeYield = values.size;
      remote = { ...teams[beforeYield], note: 'Other tab edit' };
      values.set(TEAM_PREFIX + remote.id, JSON.stringify(remote));
      for (let index = 0; index < 3; index += 1) {
        const record = { ...store.create(), members };
        values.set(TEAM_PREFIX + record.id, JSON.stringify(record));
      }
    },
  });
  const result = await restoring.importBackup(JSON.stringify({ version: 2, teams }));
  assert.ok(beforeYield > 0 && beforeYield <= 10);
  assert.equal(result.imported, beforeYield);
  assert.equal(result.failed, teams.length - beforeYield);
  assert.ok(result.errors.every(error => error.includes('library exceeds')));
  assert.equal(values.get(TEAM_PREFIX + remote.id), JSON.stringify(remote));
  assert.equal(values.has(TEAM_PREFIX + 'restore-copy'), false);
});

test('exporting current edits replaces only that record, with a standalone recovery option', () => {
  const { store } = setup();
  const first = saveNew(store, store.create('First'));
  saveNew(store, store.create('Second'));
  const pending = { ...first, note: 'Not yet persisted' };
  const backup = JSON.parse(store.exportBackup(pending));
  assert.equal(backup.teams.length, 2);
  assert.equal(backup.teams.find(record => record.id === first.id).note, pending.note);
  assert.equal(JSON.parse(store.exportBackup(pending, { onlyCurrent: true })).teams.length, 1);
  assert.equal(store.list().teams.find(record => record.id === first.id).note, '');
});

test('cache quota recovery never prunes saved teams', async () => {
  const { store, storage, values } = setup();
  const saved = saveNew(store, store.create('Keep forever'));
  const expired = 'dexpermuter:v1:https://pokeapi.co/api/v2/generation/1/';
  values.set(expired, JSON.stringify({ savedAt: 0, data: { id: 1 } }));
  const set = storage.setItem;
  storage.setItem = (key, value) => {
    if (values.has(expired)) throw new Error('Full');
    set(key, value);
  };
  const client = createApiClient({ cache: createCompatibilityCache({ storage, now: () => 8 * 86400000 }), now: () => 8 * 86400000, fetchImpl: async () => ({ ok: true, json: async () => ({ id: 2 }) }) });
  await client.fetchResource('generation/2/');
  assert.equal(values.has(expired), false);
  assert.deepEqual(store.list().teams, [saved]);
});

test('delete removes only the requested team', () => {
  const { store, values } = setup();
  const first = saveNew(store, store.create());
  const second = saveNew(store, store.create());
  values.set('other-app', 'keep');
  store.remove(first.id, { expectedRevision: store.load(first.id).revision });
  assert.deepEqual(store.list().teams, [second]);
  assert.equal(values.get('other-app'), 'keep');
});

test('a conflict backup preserves both saved and in-memory edits under separate IDs', () => {
  const { store } = setup();
  const saved = saveNew(store, store.create());
  const backup = JSON.parse(store.exportBackup({ ...saved, note: 'Local conflicting edit' }, { asCopy: true }));
  assert.equal(backup.teams.length, 2);
  assert.equal(new Set(backup.teams.map(record => record.id)).size, 2);
  assert.deepEqual(backup.teams.map(record => record.note), ['', 'Local conflicting edit']);
});

test('revision tokens compare exact bytes and are scoped to a team and adapter', () => {
  const { store, values, storage } = setup();
  const draft = store.create();
  const absent = store.load(draft.id).revision;
  const secondAbsent = store.load(draft.id).revision;
  assert.notEqual(secondAbsent, absent);
  store.assertRevision(draft.id, { expectedRevision: absent });
  store.assertRevision(draft.id, { expectedRevision: secondAbsent });
  assert.throws(() => store.save(draft), { category: 'conflict' });
  assert.throws(() => store.save(store.create(), { expectedRevision: absent }), { category: 'conflict' });
  const foreign = createTeamStorage({ getStorage: () => storage }).read(draft.id).revision;
  assert.throws(() => store.save(draft, { expectedRevision: foreign }), { category: 'conflict' });
  const saved = store.save(draft, { expectedRevision: absent });
  assert.equal(store.load(draft.id).revision, saved.revision);
  assert.throws(() => store.save(draft, { expectedRevision: secondAbsent }), { category: 'conflict' });
  const raw = JSON.stringify(saved.record, null, 2);
  values.set(TEAM_PREFIX + draft.id, raw);
  assert.deepEqual(store.load(draft.id).record, saved.record);
  assert.notEqual(store.load(draft.id).revision, saved.revision);
  store.exportBackup();
  assert.throws(() => store.save(draft, { expectedRevision: saved.revision }), { category: 'conflict' });
  assert.equal(values.get(TEAM_PREFIX + draft.id), raw);
  const latest = store.load(draft.id).revision;
  values.delete(TEAM_PREFIX + draft.id);
  assert.equal(store.load(draft.id).record, null);
  values.set(TEAM_PREFIX + draft.id, raw);
  assert.notEqual(store.load(draft.id).revision, latest);
});

test('blocked storage reads fail distinctly and leave current-team exports usable', () => {
  const { store, storage } = setup();
  const draft = store.create();
  const revision = store.load(draft.id).revision;
  saveNew(store, store.create('Existing'));
  storage.getItem = () => { throw new DOMException('Private detail', 'SecurityError'); };
  assert.equal(store.list().unavailable, true);
  assert.throws(() => store.save(draft, { expectedRevision: revision }), { category: 'access-blocked' });
  assert.deepEqual(JSON.parse(store.exportBackup(draft, { onlyCurrent: true })).teams, [draft]);
});

for (const outcome of ['success', 'quota', 'edited', 'deleted', 'hook error', 'blocked']) {
  test(`quota recovery handles ${outcome} without overwriting another revision`, () => {
    let recoveries = 0;
    const { store, values, storage } = setup({
      recoverLegacyQuota() {
        recoveries += 1;
        if (outcome === 'edited') values.set(key, remote);
        if (outcome === 'deleted') values.delete(key);
        if (outcome === 'hook error') throw new Error('Failed to recover');
      },
    });
    const saved = saveNew(store, store.create());
    const key = TEAM_PREFIX + saved.id;
    const remote = JSON.stringify({ ...saved, note: 'Other tab' });
    const revision = store.load(saved.id).revision;
    const original = values.get(key);
    let writes = 0;
    storage.setItem = (key, raw) => {
      writes += 1;
      if (outcome === 'blocked') throw new DOMException('Blocked', 'SecurityError');
      if (writes === 1 || outcome === 'quota') throw new DOMException('Full', 'QuotaExceededError');
      values.set(key, raw);
    };
    const draft = { ...saved, note: 'Local edit' };
    const save = () => store.save(draft, { expectedRevision: revision });
    if (outcome === 'success') assert.equal(save().record.note, draft.note);
    else {
      const category = { edited: 'conflict', deleted: 'conflict', blocked: 'access-blocked' }[outcome] ?? 'quota';
      assert.throws(save, { category });
      assert.equal(values.get(key), { edited: remote, deleted: undefined, quota: original, blocked: original, 'hook error': original }[outcome]);
      assert.deepEqual(JSON.parse(store.exportBackup(draft, { onlyCurrent: true })).teams, [draft]);
    }
    assert.equal(writes, ['success', 'quota'].includes(outcome) ? 2 : 1);
    assert.equal(recoveries, outcome === 'blocked' ? 0 : 1);
  });
}

test('full-library backup fails if storage stops responding partway through the scan', () => {
  const { store, storage } = setup();
  const first = saveNew(store, store.create('First'));
  const second = saveNew(store, store.create('Second'));
  const getItem = storage.getItem;
  storage.getItem = key => {
    if (key === TEAM_PREFIX + second.id) throw new DOMException('Blocked', 'SecurityError');
    return getItem(key);
  };
  assert.deepEqual(store.list(), { teams: [first], unreadable: 0, unavailable: true });
  assert.throws(() => store.exportBackup(), { category: 'access-blocked' });
  assert.deepEqual(JSON.parse(store.exportBackup(first, { onlyCurrent: true })).teams, [first]);
});

test('remote deletion and clear evict cached revisions without invalidating held tokens', () => {
  const target = new EventTarget();
  const { store, storage } = setup({ eventTarget: target });
  const first = saveNew(store, store.create());
  const second = saveNew(store, store.create());
  const draft = store.create();
  const firstRevision = store.load(first.id).revision;
  const secondRevision = store.load(second.id).revision;
  const absentRevision = store.load(draft.id).revision;
  const changes = [];
  store.subscribe(({ id }) => changes.push(id === null ? store.load(second.id).revision : store.load(id).revision));
  const emit = (key, storageArea = storage) => target.dispatchEvent(
    Object.assign(new Event('storage'), { key, storageArea, newValue: null }),
  );

  // The key has the same bytes again by the time the earlier deletion is delivered.
  emit(TEAM_PREFIX + first.id, {});
  assert.equal(store.load(first.id).revision, firstRevision);
  emit(TEAM_PREFIX + first.id);
  assert.notEqual(changes[0], firstRevision);
  assert.equal(store.load(second.id).revision, secondRevision);
  store.assertRevision(first.id, { expectedRevision: firstRevision });

  emit(null);
  assert.notEqual(changes[1], secondRevision);
  store.assertRevision(second.id, { expectedRevision: secondRevision });
  assert.notEqual(store.load(draft.id).revision, absentRevision);
  assert.equal(store.save(draft, { expectedRevision: absentRevision }).record.id, draft.id);
});

test('storage subscriptions filter areas and namespaces and detach on unsubscribe or close', () => {
  const target = new EventTarget();
  const storage = {};
  const adapter = createTeamStorage({ getStorage: () => storage, eventTarget: target });
  const changes = [];
  const listener = change => changes.push(change);
  const emit = (key, storageArea = storage) => target.dispatchEvent(Object.assign(new Event('storage'), { key, storageArea }));
  const unsubscribe = adapter.subscribe(listener);
  emit('other-app');
  emit(TEAM_PREFIX + 'team', {});
  emit(TEAM_PREFIX + 'team');
  emit(null);
  unsubscribe();
  emit(TEAM_PREFIX + 'ignored');
  adapter.subscribe(listener);
  adapter.close();
  emit(null);
  assert.deepEqual(changes, [{ id: 'team' }, { id: null }]);
});
