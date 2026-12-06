import { permuteDexNumber, validateDexNumber } from './permute.js';
import { StorageError } from './storage/errors.js';

export const MAX_BACKUP_BYTES = 1024 * 1024;
const RESTORE_BATCH_SIZE = 10;
const RESTORE_BATCH_MS = 12;

function bytes(text) {
  return new TextEncoder().encode(text).byteLength;
}

function validateLegacyChallenge(value) {
  if (!value || value.version !== 1) throw new Error('Unsupported saved record version.');
  if (typeof value.id !== 'string' || !/^[a-zA-Z0-9-]{1,100}$/.test(value.id)) throw new Error('Invalid team identifier.');
  if (typeof value.name !== 'string' || !value.name.trim() || value.name.trim().length > 80) throw new Error('Use a team name of 1–80 characters.');
  validateDexNumber(value.startingNumber);
  const allowed = new Set(permuteDexNumber(value.startingNumber));
  if (!Array.isArray(value.selectedNumbers) || value.selectedNumbers.length > allowed.size ||
      new Set(value.selectedNumbers).size !== value.selectedNumbers.length || !value.selectedNumbers.every(number => allowed.has(number))) {
    throw new Error('Shortlisted numbers must be valid permutations of the starting number.');
  }
  if (typeof value.note !== 'string' || value.note.length > 1000) throw new Error('Notes must contain at most 1,000 characters.');
  if (![value.createdAt, value.updatedAt].every(date => typeof date === 'string' && Number.isFinite(Date.parse(date))) ||
      Date.parse(value.updatedAt) < Date.parse(value.createdAt)) throw new Error('Invalid team dates.');
  return {
    version: 1, id: value.id, name: value.name.trim(), startingNumber: value.startingNumber,
    selectedNumbers: [...value.selectedNumbers].sort((a, b) => a - b), note: value.note,
    createdAt: value.createdAt, updatedAt: value.updatedAt,
  };
}

export function validateTeam(value) {
  if (value?.version === 1) {
    const legacy = validateLegacyChallenge(value);
    value = { ...legacy, version: 2, members: legacy.selectedNumbers.map(number => ({ number, name: null })), searchContext: legacy.startingNumber };
  }
  if (!value || value.version !== 2) throw new Error('Unsupported team version.');
  if (typeof value.id !== 'string' || !/^[a-zA-Z0-9-]{1,100}$/.test(value.id)) throw new Error('Invalid team identifier.');
  if (typeof value.name !== 'string' || !value.name.trim() || value.name.trim().length > 80) throw new Error('Use a team name of 1–80 characters.');
  if (!Array.isArray(value.members)) throw new Error('Team members must be a list.');
  const members = value.members.map(member => {
    validateDexNumber(member?.number);
    if (member.name != null && (typeof member.name !== 'string' || !member.name.trim() || member.name.length > 200)) throw new Error('Invalid Pokémon display name.');
    return { number: member.number, name: member.name ?? null };
  });
  if (new Set(members.map(member => member.number)).size !== members.length) throw new Error('A Pokémon can only appear once in a team.');
  if (value.searchContext != null) validateDexNumber(value.searchContext);
  if (typeof value.note !== 'string' || value.note.length > 1000) throw new Error('Notes must contain at most 1,000 characters.');
  if (![value.createdAt, value.updatedAt].every(date => typeof date === 'string' && Number.isFinite(Date.parse(date))) ||
      Date.parse(value.updatedAt) < Date.parse(value.createdAt)) throw new Error('Invalid team dates.');
  return {
    version: 2, id: value.id, name: value.name.trim(), members, note: value.note,
    searchContext: value.searchContext ?? null, createdAt: value.createdAt, updatedAt: value.updatedAt,
  };
}

function backupText(teams) {
  return JSON.stringify({ version: 2, teams }, null, 2);
}

function decode(id, raw) {
  try {
    const record = validateTeam(JSON.parse(raw));
    if (record.id === id) return record;
  } catch { /* Treat invalid JSON and records alike. */ }
  throw new StorageError('invalid-data');
}

/** @returns {import('./storage/contracts.js').TeamRepository} */
export function createTeamRepository({
  adapter,
  now = Date.now,
  createId = () => globalThis.crypto.randomUUID(),
  yieldRestore = () => new Promise(resolve => setTimeout(resolve, 0)),
}) {
  function load(id) {
    const { raw, revision } = adapter.read(id);
    return { record: raw === null ? null : decode(id, raw), revision };
  }

  function list({ strict = false } = {}) {
    const teams = [];
    let unreadable = 0;
    let unavailable = false;
    try {
      for (const id of adapter.ids()) {
        const { raw } = adapter.read(id);
        if (raw === null) continue;
        try { teams.push(decode(id, raw)); } catch { unreadable += 1; }
      }
    } catch (error) {
      if (strict) throw error;
      unavailable = true;
    }
    teams.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || a.id.localeCompare(b.id));
    return { teams, unreadable, unavailable };
  }

  function create(name = 'My team') {
    const date = new Date(now()).toISOString();
    return validateTeam({ version: 2, id: createId(), name, members: [], note: '', searchContext: null, createdAt: date, updatedAt: date });
  }

  function save(record, { expectedRevision } = {}) {
    const validated = validateTeam(record);
    validated.updatedAt = new Date(Math.max(now(), Date.parse(validated.createdAt))).toISOString();
    const library = list({ strict: true });
    const records = [...library.teams.filter(item => item.id !== validated.id), validated];
    if (bytes(backupText(records)) > MAX_BACKUP_BYTES) {
      adapter.assertRevision(validated.id, { expectedRevision });
      throw new StorageError('library-full');
    }
    const revision = adapter.write(validated.id, JSON.stringify(validated), { expectedRevision });
    return { record: validated, revision };
  }

  function exportBackup(current = null, { onlyCurrent = false, asCopy = false } = {}) {
    const records = onlyCurrent ? [] : list({ strict: true }).teams;
    if (current) {
      const validated = validateTeam(current);
      if (asCopy) validated.id = createId();
      const index = records.findIndex(record => record.id === validated.id);
      if (index < 0) records.push(validated);
      else records[index] = validated;
    }
    const text = backupText(records);
    if (bytes(text) > MAX_BACKUP_BYTES) throw new Error('This backup exceeds 1 MiB. Export your current team separately.');
    return text;
  }

  async function importBackup(text) {
    if (typeof text !== 'string' || bytes(text) > MAX_BACKUP_BYTES) throw new Error('Choose a JSON backup no larger than 1 MiB.');
    let envelope;
    try { envelope = JSON.parse(text); } catch { throw new Error('This file is not a valid JSON backup.'); }
    const entries = envelope?.version === 1 ? envelope.challenges : envelope?.version === 2 ? envelope.teams : null;
    if (!Array.isArray(entries) || entries.some(record => record?.version !== envelope.version)) throw new Error('Unsupported backup format or version.');
    // Validate the entire file before the first write; unknown fields are discarded.
    const records = entries.map(validateTeam);
    if (new Set(records.map(record => record.id)).size !== records.length) throw new Error('The backup contains duplicate team identifiers.');
    const report = { imported: 0, skipped: 0, failed: 0, errors: [] };
    let batchStart = performance.now();
    let batchCount = 0;
    for (const [index, record] of records.entries()) {
      try {
        let { raw, revision } = adapter.read(record.id);
        if (raw !== null) {
          let existing;
          try { existing = decode(record.id, raw); } catch { /* Preserve unreadable originals by importing a copy. */ }
          if (existing && ['name', 'searchContext', 'note', 'members'].every(key => JSON.stringify(existing[key]) === JSON.stringify(record[key]))) {
            report.skipped += 1;
          } else {
            record.id = createId();
            ({ raw, revision } = adapter.read(record.id));
            if (raw !== null) throw new StorageError('conflict');
          }
        }
        if (raw === null) {
          save(record, { expectedRevision: revision });
          report.imported += 1;
        }
      } catch (error) {
        report.failed += 1;
        report.errors.push(`${record.name}: ${error.message}`);
      }
      batchCount += 1;
      if (index + 1 < records.length &&
          (batchCount >= RESTORE_BATCH_SIZE || performance.now() - batchStart >= RESTORE_BATCH_MS)) {
        await yieldRestore();
        batchStart = performance.now();
        batchCount = 0;
      }
    }
    return report;
  }

  return { create, list, load, save, assertRevision: adapter.assertRevision, remove: adapter.remove, exportBackup, importBackup, subscribe: adapter.subscribe, close: adapter.close };
}
