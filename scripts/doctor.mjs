/**
 * Ledger setup check — run after moving the repo or the finance folder.
 *
 *   npm run doctor
 *
 * Verifies dependencies, config files, vault layout, and that nothing holding
 * financial data is tracked by git or sitting in a cloud-synced folder.
 * Exits non-zero if anything is actually broken; warnings don't fail the run.
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'fs';
import { execFileSync } from 'child_process';
import { dirname, join, resolve, sep } from 'path';
import { fileURLToPath } from 'url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PLACEHOLDER = '/path/to/your/obsidian/vault/Finance';

// Folder names that mean a cloud client is copying the contents off this machine.
const SYNC_MARKERS = ['OneDrive', 'Dropbox', 'iCloudDrive', 'iCloud Drive', 'Google Drive', 'GoogleDrive', 'Creative Cloud Files'];

let failures = 0;
let warnings = 0;

const ok = (msg, detail) => console.log(`  \x1b[32m✓\x1b[0m ${msg}${detail ? `\n      ${detail}` : ''}`);
const warn = (msg, detail) => { warnings++; console.log(`  \x1b[33m!\x1b[0m ${msg}${detail ? `\n      ${detail}` : ''}`); };
const fail = (msg, detail) => { failures++; console.log(`  \x1b[31m✗\x1b[0m ${msg}${detail ? `\n      ${detail}` : ''}`); };
const section = (name) => console.log(`\n\x1b[1m${name}\x1b[0m`);

/**
 * Read and parse a JSON config, reporting precisely which step failed.
 */
function loadJSON(path, label) {
  if (!existsSync(path)) {
    fail(`${label} is missing`, `Copy the template: ${label.replace(/\.json$/, '.example.json')} → ${label}`);
    return null;
  }
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf-8'));
    ok(`${label} parses`);
    return parsed;
  } catch (err) {
    fail(`${label} is not valid JSON`, `${err.message}\n      On Windows, backslashes must be doubled: "C:\\\\Projects\\\\Finances"`);
    return null;
  }
}

function countMarkdown(dir) {
  try {
    return readdirSync(dir).filter(f => f.endsWith('.md')).length;
  } catch {
    return 0;
  }
}

/**
 * Report any cloud-sync folder in a path.
 */
function syncMarkerIn(path) {
  const parts = path.split(/[\\/]/);
  return SYNC_MARKERS.find(m => parts.some(p => p.toLowerCase() === m.toLowerCase()));
}

console.log('\x1b[1mLedger setup check\x1b[0m');
console.log(`Repo: ${REPO}`);

// --- Dependencies ---------------------------------------------------------
section('Dependencies');

if (existsSync(join(REPO, 'node_modules', 'chart.js', 'dist', 'chart.umd.min.js'))) {
  ok('chart.js present (inlined into the dashboard at generation time)');
} else {
  fail('chart.js is missing — the dashboard cannot be generated', 'Run: npm install');
}

if (existsSync(join(REPO, 'node_modules', 'trash'))) {
  ok('trash present (used by --cleanup and --cleanup-only)');
} else {
  fail('trash is missing — cleanup commands will not run', 'Run: npm install');
}

// --- Config ---------------------------------------------------------------
section('Config');

const settings = loadJSON(join(REPO, 'config', 'settings.json'), 'config/settings.json');
loadJSON(join(REPO, 'config', 'banks.json'), 'config/banks.json');
loadJSON(join(REPO, 'config', 'categories.json'), 'config/categories.json');

let vaultDir = null;
if (settings) {
  vaultDir = settings.vaultFinanceDir;
  if (!vaultDir) {
    fail('vaultFinanceDir is not set in config/settings.json');
  } else if (vaultDir === PLACEHOLDER) {
    fail('vaultFinanceDir is still the example placeholder', 'Point it at your real finance folder.');
  } else if (!existsSync(vaultDir)) {
    fail('vaultFinanceDir points at a folder that does not exist', `Configured: ${vaultDir}`);
    vaultDir = null;
  } else if (!statSync(vaultDir).isDirectory()) {
    fail('vaultFinanceDir is not a directory', `Configured: ${vaultDir}`);
    vaultDir = null;
  } else {
    ok('vaultFinanceDir exists', vaultDir);
  }
}

// --- Vault layout ---------------------------------------------------------
section('Finance folder layout');

if (!vaultDir) {
  warn('Skipped — vaultFinanceDir is not usable yet');
} else {
  // monthly/ and accounts/ are never created automatically; imports/ is needed by --batch.
  for (const sub of ['monthly', 'accounts', 'imports']) {
    const path = join(vaultDir, sub);
    if (existsSync(path)) {
      ok(`${sub}/ exists`);
    } else {
      fail(`${sub}/ is missing — imports will fail`, `Create it: ${path}`);
    }
  }

  const accounts = countMarkdown(join(vaultDir, 'accounts'));
  if (accounts > 0) {
    ok(`${accounts} account note(s) found`);
  } else {
    warn('No account notes found in accounts/', 'Balance updates will be skipped with a warning rather than applied.');
  }

  const monthly = countMarkdown(join(vaultDir, 'monthly'));
  if (monthly > 0) ok(`${monthly} monthly note(s) found`);
  else warn('No monthly notes found in monthly/', 'Expected if this is a fresh start; a problem if you just migrated.');

  if (existsSync(join(vaultDir, 'budget-targets.md'))) ok('budget-targets.md present');
  else warn('budget-targets.md not found', 'Budget-vs-actual charts will show no targets.');
}

// --- Privacy --------------------------------------------------------------
section('Privacy');

for (const [label, path] of [['Repo', REPO], ['Finance folder', vaultDir]]) {
  if (!path) continue;
  const marker = syncMarkerIn(path);
  if (marker) fail(`${label} sits inside a ${marker} folder`, `Financial data is being copied off this machine: ${path}`);
  else ok(`${label} is not under a known cloud-sync folder`);
}

if (vaultDir && existsSync(join(vaultDir, '.obsidian', 'sync.json'))) {
  warn('This vault appears to have Obsidian Sync configured', 'Confirm in Obsidian: Settings → Sync. Disconnect it to keep balances local.');
} else if (vaultDir && existsSync(join(vaultDir, '.obsidian'))) {
  ok('Opened as an Obsidian vault, no Sync config found');
}

// With autoCommit on, financial notes go into the finance folder's git repo.
// That is only safe while the repo has nowhere to push them.
if (vaultDir && settings?.autoCommit === true) {
  const vaultGit = (...a) => execFileSync('git', ['-C', vaultDir, ...a], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  let top = null;
  try { top = vaultGit('rev-parse', '--show-toplevel'); } catch { /* not a repo, or no git */ }
  if (!top) {
    warn('autoCommit is on, but the finance folder is not a git repo', `Nothing will be committed. Run: git init "${vaultDir}"`);
  } else {
    const remotes = vaultGit('remote', '-v').split('\n').filter(Boolean)
      .map(l => l.split(/\s+/).slice(0, 2).join(' '))
      .filter((l, i, all) => all.indexOf(l) === i);
    if (remotes.length > 0) {
      warn('autoCommit is on and the finance folder\'s git repo has a remote', `Anything that pushes this repo sends your financial notes there.\n      Repo: ${top}\n      ${remotes.join('\n      ')}\n      Remove the remote or set "autoCommit": false.`);
    } else {
      ok('autoCommit is on; the finance folder\'s git repo has no remote', top);
    }
  }
}

// Confirm git is not tracking anything holding financial data.
try {
  const tracked = execFileSync('git', ['ls-files'], { cwd: REPO, encoding: 'utf-8' })
    .split('\n')
    .filter(Boolean);

  const sensitive = tracked.filter(f =>
    /^config\/(settings|banks|categories)\.json$/.test(f) ||
    f.startsWith('data/') ||
    f.startsWith('output/')
  );

  if (sensitive.length === 0) {
    ok('git tracks no configs, dashboards, or net worth history');
  } else {
    fail('git is tracking files that contain financial data', sensitive.join('\n      '));
  }

  const status = execFileSync('git', ['status', '--porcelain', '--ignored=no'], { cwd: REPO, encoding: 'utf-8' });
  const untrackedSensitive = status.split('\n')
    .filter(l => l.startsWith('??'))
    .map(l => l.slice(3))
    .filter(f => f.startsWith('data/') || f.startsWith('output/') || /^config\/.*\.json$/.test(f));

  if (untrackedSensitive.length > 0) {
    fail('Financial files are visible to git (not ignored)', `${untrackedSensitive.join('\n      ')}\n      Check .gitignore before committing.`);
  } else {
    ok('No financial files are exposed to git');
  }
} catch {
  warn('Could not run git checks', 'Not a git repo, or git is not on PATH.');
}

// --- Summary --------------------------------------------------------------
console.log('');
if (failures > 0) {
  console.log(`\x1b[31m${failures} problem(s)\x1b[0m, ${warnings} warning(s). Fix the ✗ items above.`);
  process.exit(1);
}
console.log(warnings > 0
  ? `\x1b[32mNo problems\x1b[0m, ${warnings} warning(s) worth a look.`
  : '\x1b[32mAll checks passed.\x1b[0m');
