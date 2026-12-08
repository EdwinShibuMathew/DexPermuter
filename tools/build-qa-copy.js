// Builds a copy of the site for manual QA. Never deploy it to the live origin.
import { execFileSync } from 'node:child_process';
import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const APP_SCRIPT = '<script type="module" src="./js/app.js"></script>';
const PANEL_FILE = 'qa-panel.js';
const CONFIG = `// Test copy only: the page address selects the cache version.
const version = new URLSearchParams(globalThis.location?.search).get('v');
export const CACHE_INTEGRATION_ENABLED = version === 'b' || version === 'c';
export const API_CACHE_BACKEND = version === 'c' ? 'indexeddb' : 'memory';
`;

function buildId() {
  const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  try {
    const changed = git('status', '--porcelain', '--', 'index.html', 'css', 'js', 'tools');
    return git('rev-parse', '--short', 'HEAD') + (changed ? '-modified' : '');
  } catch {
    return 'unknown';
  }
}

// Only an empty folder or an earlier test copy may be overwritten.
async function prepare(outDir) {
  const fromOutput = path.relative(outDir, ROOT);
  if (!fromOutput.startsWith('..') && !path.isAbsolute(fromOutput)) {
    throw new Error('The output folder must not contain the repository.');
  }
  await mkdir(outDir, { recursive: true });
  const existing = await readdir(outDir);
  if (existing.length && !existing.includes(PANEL_FILE)) {
    throw new Error(`Refusing to overwrite ${outDir}: it is not empty and not an earlier test copy.`);
  }
  await Promise.all(['css', 'js'].map(name => rm(path.join(outDir, name), { recursive: true, force: true })));
}

export async function buildQaCopy(outDir = path.join(ROOT, '_qa')) {
  const target = path.resolve(outDir);
  const html = await readFile(path.join(ROOT, 'index.html'), 'utf8');
  if (!html.includes(APP_SCRIPT)) throw new Error('index.html no longer contains the expected app script tag.');
  const build = buildId();

  await prepare(target);
  await cp(path.join(ROOT, 'tools', PANEL_FILE), path.join(target, PANEL_FILE));
  for (const name of ['css', 'js']) await cp(path.join(ROOT, name), path.join(target, name), { recursive: true });
  await writeFile(path.join(target, 'js', 'storage', 'config.js'), CONFIG);
  await writeFile(path.join(target, 'index.html'), html.replace(APP_SCRIPT, [
    '<meta name="robots" content="noindex">',
    `<script src="./${PANEL_FILE}" data-build="${build}"></script>`,
    APP_SCRIPT,
  ].join('\n    ')));
  return { target, build };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { target, build } = await buildQaCopy(process.argv[2]);
  console.log(`Test copy ${build} written to ${target}`);
}
