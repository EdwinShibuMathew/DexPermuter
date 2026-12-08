import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { buildQaCopy } from '../tools/build-qa-copy.js';

const source = file => readFile(new URL(`../${file}`, import.meta.url), 'utf8');

async function scratch(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'dexpermuter-qa-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('QA copy selects the cache version from the address', async t => {
  const directory = await scratch(t);
  const before = await Promise.all(['index.html', 'js/storage/config.js'].map(source));
  await buildQaCopy(directory);
  await buildQaCopy(directory);

  const config = await readFile(path.join(directory, 'js/storage/config.js'), 'utf8');
  t.after(() => { delete globalThis.location; });
  for (const [search, enabled, backend] of [
    ['', false, 'memory'], ['?v=a', false, 'memory'], ['?v=b', true, 'memory'], ['?v=c', true, 'indexeddb'],
  ]) {
    globalThis.location = { search };
    const loaded = await import(`data:text/javascript,${encodeURIComponent(`${config}\n// ${search}`)}`);
    assert.equal(loaded.CACHE_INTEGRATION_ENABLED, enabled, search);
    assert.equal(loaded.API_CACHE_BACKEND, backend, search);
  }

  const html = await readFile(path.join(directory, 'index.html'), 'utf8');
  assert.match(html, /<meta name="robots" content="noindex">/);
  assert.ok(html.indexOf('./qa-panel.js') < html.indexOf('./js/app.js'));
  assert.deepEqual(await Promise.all(['index.html', 'js/storage/config.js'].map(source)), before);
});

test('QA panel blocks only PokéAPI requests while switched on', async () => {
  const stored = new Map();
  const requested = [];
  const window = {
    location: { search: '?v=b' },
    sessionStorage: { getItem: key => stored.get(key) ?? null },
    fetch: async url => { requested.push(url); },
  };
  vm.runInNewContext(await source('tools/qa-panel.js'), {
    window,
    document: { currentScript: { dataset: { build: 'test' } }, addEventListener() {} },
    URLSearchParams,
  });

  await window.fetch('https://pokeapi.co/api/v2/pokemon/25/');
  stored.set('qa:block-api', 'on');
  await assert.rejects(window.fetch('https://pokeapi.co/api/v2/pokemon/25/'), { message: /blocked/ });
  await window.fetch('./css/styles.css');
  assert.deepEqual(requested, ['https://pokeapi.co/api/v2/pokemon/25/', './css/styles.css']);
});

test('QA build refuses to overwrite an unrelated folder', async t => {
  const directory = await scratch(t);
  await writeFile(path.join(directory, 'keep.txt'), 'keep');
  await assert.rejects(buildQaCopy(directory), /Refusing to overwrite/);
  assert.equal(await readFile(path.join(directory, 'keep.txt'), 'utf8'), 'keep');
});
