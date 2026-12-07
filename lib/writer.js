import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __writerDirname = dirname(fileURLToPath(import.meta.url));
const SETTINGS_PATH = join(__writerDirname, '..', 'config', 'settings.json');

if (!existsSync(SETTINGS_PATH)) {
  console.error('❌ Missing config/settings.json — copy config/settings.example.json and set your vault path.');
  process.exit(1);
}

const settings = JSON.parse(readFileSync(SETTINGS_PATH, 'utf-8'));
const VAULT_FINANCE_DIR = settings.vaultFinanceDir;
// Opt-in: only an explicit true turns on git commits in the finance folder.
const AUTO_COMMIT = settings.autoCommit === true;
const MONTHLY_DIR = join(VAULT_FINANCE_DIR, 'monthly');
const ACCOUNTS_DIR = join(VAULT_FINANCE_DIR, 'accounts');

/**
 * Generate YAML frontmatter string from an object.
 */
function toFrontmatter(data) {
  const lines = ['---'];
  for (const [key, value] of Object.entries(data)) {
    if (value === null || value === undefined) continue;
    // Quote string values containing colons to avoid YAML parse issues
    if (typeof value === 'string' && value.includes(':')) {
      lines.push(`${key}: "${value}"`);
    } else {
      lines.push(`${key}: ${value}`);
    }
  }
  lines.push('---');
  return lines.join('\n');
}

/**
 * Slugify a string for use in filenames.
 */
function slugify(str) {
  return str.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
}

/**
 * Extract year-month from a date string (various formats).
 */
function extractYearMonth(dateStr) {
  // YYYY-MM-DD
  let match = dateStr.match(/^(\d{4})-(\d{2})/);
  if (match) return `${match[1]}-${match[2]}`;

  // MM/DD/YYYY
  match = dateStr.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (match) return `${match[3]}-${match[1].padStart(2, '0')}`;

  throw new Error(`Cannot parse date: ${dateStr}`);
}

/**
 * Check if a category note already exists for the given month/account/category.
 */
function categoryNoteExists(yearMonth, accountSlug, category) {
  const filename = `${yearMonth}-${accountSlug}-${slugify(category)}.md`;
  return existsSync(join(MONTHLY_DIR, filename));
}

/**
 * Check if a monthly rollup note already exists.
 */
function rollupNoteExists(yearMonth, accountSlug) {
  const filename = `${yearMonth}-${accountSlug}.md`;
  return existsSync(join(MONTHLY_DIR, filename));
}

/**
 * Write category notes — one per category per month per account.
 * Returns list of written files and skipped duplicates.
 */
export function writeCategoryNotes(yearMonth, accountName, categorizedTotals) {
  const accountSlug = slugify(accountName);
  const written = [];
  const skipped = [];

  for (const [category, data] of Object.entries(categorizedTotals)) {
    if (categoryNoteExists(yearMonth, accountSlug, category)) {
      skipped.push(`${yearMonth}-${accountSlug}-${slugify(category)}.md (duplicate, skipped)`);
      continue;
    }

    const filename = `${yearMonth}-${accountSlug}-${slugify(category)}.md`;
    const frontmatter = toFrontmatter({
      date: yearMonth,
      account: accountName,
      type: 'category-monthly',
      category,
      amount: Math.round(data.total * 100) / 100,
      'transaction-count': data.count,
    });

    writeFileSync(join(MONTHLY_DIR, filename), frontmatter + '\n');
    written.push(filename);
  }

  return { written, skipped };
}

/**
 * Write a monthly rollup note — income, expenses, closing balance.
 */
export function writeRollupNote(yearMonth, accountName, income, expenses, closingBalance) {
  const accountSlug = slugify(accountName);

  if (rollupNoteExists(yearMonth, accountSlug)) {
    return { written: null, skipped: `${yearMonth}-${accountSlug}.md (duplicate, skipped)` };
  }

  const filename = `${yearMonth}-${accountSlug}.md`;
  const frontmatter = toFrontmatter({
    date: yearMonth,
    account: accountName,
    type: 'monthly-summary',
    income: Math.round(income * 100) / 100,
    expenses: Math.round(expenses * 100) / 100,
    'closing-balance': closingBalance !== null ? Math.round(closingBalance * 100) / 100 : null,
  });

  writeFileSync(join(MONTHLY_DIR, filename), frontmatter + '\n');
  return { written: filename, skipped: null };
}

/**
 * Update an account note's balance and as-of date.
 */
export function updateAccountBalance(accountSlug, newBalance, asOfDate) {
  const filePath = join(ACCOUNTS_DIR, `${accountSlug}.md`);
  if (!existsSync(filePath)) {
    console.warn(`  ⚠ Account file not found: ${accountSlug}.md — skipping balance update`);
    return false;
  }

  const content = readFileSync(filePath, 'utf-8');
  const updated = content
    .replace(/^balance:\s*.+$/m, `balance: ${Math.round(newBalance * 100) / 100}`)
    .replace(/^as-of:\s*.+$/m, `as-of: ${asOfDate}`);

  writeFileSync(filePath, updated);
  return true;
}

/**
 * Read all monthly notes and account notes for dashboard data.
 */
export function readAllFinanceData() {
  const monthlyNotes = [];
  const accountNotes = [];

  // Read monthly notes
  if (existsSync(MONTHLY_DIR)) {
    for (const file of readdirSync(MONTHLY_DIR)) {
      if (!file.endsWith('.md')) continue;
      const content = readFileSync(join(MONTHLY_DIR, file), 'utf-8');
      const data = parseFrontmatter(content);
      if (data) monthlyNotes.push({ file, ...data });
    }
  }

  // Read account notes
  if (existsSync(ACCOUNTS_DIR)) {
    for (const file of readdirSync(ACCOUNTS_DIR)) {
      if (!file.endsWith('.md')) continue;
      const content = readFileSync(join(ACCOUNTS_DIR, file), 'utf-8');
      const data = parseFrontmatter(content);
      if (data) accountNotes.push({ file, ...data });
    }
  }

  return { monthlyNotes, accountNotes };
}

/**
 * Parse YAML frontmatter from a markdown string (simple key: value parser).
 */
function parseFrontmatter(content) {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return null;

  const data = {};
  for (const line of match[1].split(/\r?\n/)) {
    const colonIdx = line.indexOf(':');
    if (colonIdx === -1) continue;
    const key = line.slice(0, colonIdx).trim();
    let value = line.slice(colonIdx + 1).trim();

    // Parse numbers
    if (/^-?\d+(\.\d+)?$/.test(value)) {
      value = parseFloat(value);
    } else if (value === 'true') {
      value = true;
    } else if (value === 'false') {
      value = false;
    }

    data[key] = value;
  }
  return data;
}

const DATA_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'data');

/**
 * Snapshot current net worth to data/networth-history.json.
 * Appends a new entry (or overwrites same-day entry) with full account breakdown.
 */
export function snapshotNetWorth() {
  const { accountNotes } = readAllFinanceData();

  const accounts = {};
  let assets = 0;
  let liabilities = 0;

  for (const a of accountNotes) {
    const slug = a.file.replace('.md', '');
    const balance = a.balance || 0;
    accounts[slug] = balance;

    if (a['account-type'] === 'asset') {
      assets += balance;
    } else if (a['account-type'] === 'liability') {
      liabilities += Math.abs(balance);
    }
  }

  const liquidAssets = accountNotes
    .filter(n => n['account-type'] === 'asset' && !n.registered)
    .reduce((sum, n) => sum + (n.balance || 0), 0);

  const netWorth = Math.round((assets - liabilities) * 100) / 100;
  const liquidNetWorth = Math.round((liquidAssets - liabilities) * 100) / 100;

  const snapshot = {
    date: new Date().toISOString().split('T')[0],
    netWorth,
    liquidNetWorth,
    assets: Math.round(assets * 100) / 100,
    liabilities: Math.round(liabilities * 100) / 100,
    accounts,
  };

  // Read existing history or start fresh
  if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
  const historyPath = join(DATA_DIR, 'networth-history.json');
  let history = [];
  if (existsSync(historyPath)) {
    try {
      history = JSON.parse(readFileSync(historyPath, 'utf-8'));
    } catch {
      history = [];
    }
  }

  // Overwrite same-day entry
  const existingIdx = history.findIndex(h => h.date === snapshot.date);
  if (existingIdx !== -1) {
    history[existingIdx] = snapshot;
  } else {
    history.push(snapshot);
  }

  // Sort by date
  history.sort((a, b) => a.date.localeCompare(b.date));

  writeFileSync(historyPath, JSON.stringify(history, null, 2));
  return snapshot;
}

export { extractYearMonth, slugify, VAULT_FINANCE_DIR, AUTO_COMMIT, MONTHLY_DIR, ACCOUNTS_DIR, DATA_DIR };
