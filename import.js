/**
 * Ledger — Finance Import CLI
 *
 * Usage:
 *   node import.js <file.csv> [--account <name>] [--cleanup]
 *   node import.js --batch [--cleanup]
 *
 * --batch    Process all CSVs/XLSX in the vault imports/ folder
 * --cleanup  Move processed files to the Recycle Bin after import
 * --account  Override the auto-detected account name
 * --no-commit  Skip the automatic git commit in the finance vault
 */

import { resolve, basename, extname, dirname } from 'path';
import { existsSync, readdirSync, readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { parseCSV } from './lib/parser.js';
import { readWorkbook } from './lib/xlsx-reader.js';
import { categorize } from './lib/categorizer.js';
import {
  writeCategoryNotes,
  writeRollupNote,
  updateAccountBalance,
  extractYearMonth,
  slugify,
  snapshotNetWorth,
  VAULT_FINANCE_DIR,
} from './lib/writer.js';
import { generateDashboard } from './lib/dashboard.js';
import { prepareVaultCommit, commitVault } from './lib/vault-git.js';
import { join } from 'path';
import trash from 'trash';

const IMPORTS_DIR = join(VAULT_FINANCE_DIR, 'imports');

// --- Parse CLI arguments ---
const args = process.argv.slice(2);

if (args.includes('--help') || (args.length === 0)) {
  console.log(`
Ledger — Finance Import

Usage:
  node import.js --batch              Import all files from 50_Finance/imports/
  node import.js --cleanup-only       Delete all files in imports/ (run after review)
  node import.js --uncategorized-only List uncategorized vendor names only (no amounts)
  node import.js --balance <slug> <amount>  Update account balance manually
  node import.js <file> [--account <name>]

Options:
  --batch               Import all CSVs/XLSX from 50_Finance/imports/
  --cleanup-only        Delete import files without re-importing (use after review)
  --uncategorized-only  Scan imports and list only uncategorized vendor descriptions
                        (privacy-safe — no dollar amounts or balances shown)
  --balance             Manually set an account balance (e.g. --balance pc-financial-spending 1250.00)
  --cleanup             Move each file to the Recycle Bin after import (review first)
  --account             Override account name (single file only)
  --no-commit           Don't auto-commit changed notes to the vault's git repo

Recommended workflow:
  1. node import.js --batch          # import without deleting
  2. node import.js --uncategorized-only  # review uncategorized vendors
  3. node import.js --cleanup-only   # delete imports after review
`);
  process.exit(0);
}

const isBatch = args.includes('--batch');
const doCleanup = args.includes('--cleanup');
const cleanupOnly = args.includes('--cleanup-only');
const uncategorizedOnly = args.includes('--uncategorized-only');
const balanceIdx = args.indexOf('--balance');
const noCommit = args.includes('--no-commit');

// --- Uncategorized-only mode (privacy-safe for AI review) ---
if (uncategorizedOnly) {
  if (!existsSync(IMPORTS_DIR)) {
    console.log('📭 No imports folder found.');
    process.exit(0);
  }
  const csvFiles = readdirSync(IMPORTS_DIR)
    .filter(f => f.endsWith('.csv'))
    .map(f => join(IMPORTS_DIR, f));

  if (csvFiles.length === 0) {
    console.log('📭 No CSV files to scan.');
    process.exit(0);
  }

  const uncategorized = new Map(); // bankName -> Set of descriptions
  for (const csvPath of csvFiles) {
    try {
      const result = parseCSV(csvPath);
      for (const tx of result.transactions) {
        const category = tx.category || categorize(tx.description);
        if (category === 'other') {
          const key = result.bankName;
          if (!uncategorized.has(key)) uncategorized.set(key, new Set());
          uncategorized.get(key).add(tx.description.trim());
        }
      }
    } catch (err) {
      console.error(`⚠️  Could not scan ${basename(csvPath)}: ${err.message}`);
    }
  }

  if (uncategorized.size === 0) {
    console.log('✅ No uncategorized transactions found. All vendors are mapped.');
  } else {
    console.log('⚠️  UNCATEGORIZED VENDOR DESCRIPTIONS — needs keyword mapping:\n');
    for (const [bank, descriptions] of uncategorized) {
      console.log(`  📋 ${bank}:`);
      for (const desc of descriptions) {
        console.log(`     • ${desc}`);
      }
      console.log('');
    }
    console.log('→ Add keywords to config/categories.json to categorize these.');
  }
  process.exit(0);
}

// --- Balance update mode ---
if (balanceIdx !== -1) {
  const accountSlug = args[balanceIdx + 1];
  const amount = parseFloat(args[balanceIdx + 2]);
  if (!accountSlug || isNaN(amount)) {
    console.error('❌ Usage: node import.js --balance <account-slug> <amount>');
    console.error('   Example: node import.js --balance pc-financial-spending 1250.00');
    process.exit(1);
  }
  const today = new Date().toISOString().split('T')[0];
  const vaultCommit = noCommit ? null : prepareVaultCommit();
  const updated = updateAccountBalance(accountSlug, amount, today);
  if (updated) {
    console.log(`💰 Updated ${accountSlug}: $${amount.toFixed(2)} (as of ${today})`);
    generateDashboard();
    console.log('📊 Dashboard regenerated.');
    const snap = snapshotNetWorth();
    console.log(`📸 Net worth snapshot: $${snap.netWorth.toLocaleString('en-CA', { minimumFractionDigits: 2 })}`);
    commitVault(vaultCommit, `Set ${accountSlug} balance (${today})`);
  } else {
    console.error(`❌ Account not found: ${accountSlug}`);
    process.exit(1);
  }
  process.exit(0);
}

// --- Cleanup-only mode ---
if (cleanupOnly) {
  if (!existsSync(IMPORTS_DIR)) {
    console.log('📭 No imports folder found.');
    process.exit(0);
  }
  const files = readdirSync(IMPORTS_DIR).filter(f => !f.startsWith('.'));
  if (files.length === 0) {
    console.log('📭 No files to clean up.');
    process.exit(0);
  }
  for (const f of files) {
    await trash(join(IMPORTS_DIR, f));
    console.log(`🗑️  Recycled: ${f}`);
  }
  console.log(`\n✅ Moved ${files.length} file(s) to Recycle Bin.`);
  process.exit(0);
}
const accountIdx = args.indexOf('--account');
const accountOverride = accountIdx !== -1 ? args[accountIdx + 1] : null;

// --- Investment XLSX handler (config-driven) ---

function processInvestmentXlsx(filePath) {
  const wb = readWorkbook(filePath);

  // Load bank configs that have xlsxConfig. Resolved against this file's location,
  // not the working directory, so the importer works from any cwd.
  const configPath = resolve(dirname(fileURLToPath(import.meta.url)), 'config', 'banks.json');
  const banks = JSON.parse(readFileSync(configPath, 'utf-8'));
  const xlsxBanks = Object.entries(banks)
    .filter(([, bank]) => bank.xlsxConfig)
    .map(([key, bank]) => ({ key, ...bank }));

  // Find matching bank config by checking for expected sheet names
  let matched = null;
  for (const bank of xlsxBanks) {
    if (wb[bank.xlsxConfig.sheetName]) {
      matched = bank;
      break;
    }
  }

  if (!matched) {
    const expectedSheets = xlsxBanks.map(b => b.xlsxConfig.sheetName).join(', ');
    throw new Error(`No matching sheet found in XLSX. Expected one of: ${expectedSheets}`);
  }

  const { sheetName, balanceColumn, accountTypeColumn, accountMap } = matched.xlsxConfig;
  const rows = wb[sheetName];

  console.log(`✅ Detected: ${matched.name} Investment Summary`);
  console.log(`   ${rows.length} account(s) found\n`);

  const today = new Date().toISOString().split('T')[0];

  for (const row of rows) {
    const accountType = String(row[accountTypeColumn] ?? '').trim();
    // Spreadsheet values must not reach inherited Object keys ("constructor",
    // "__proto__"), so only own properties of the config map count as a match.
    const slug = Object.hasOwn(accountMap, accountType) ? accountMap[accountType] : null;

    if (!slug) {
      console.log(`   ⚠️  Unknown account type: ${accountType || '(blank)'} — skipped`);
      continue;
    }

    // Cells formatted as text ("$45,230.18") arrive as strings — normalize before use.
    const totalEquity = typeof row[balanceColumn] === 'number'
      ? row[balanceColumn]
      : parseFloat(String(row[balanceColumn] ?? '').replace(/[,$\s]/g, '')) || 0;

    const updated = updateAccountBalance(slug, totalEquity, today);
    if (updated) {
      console.log(`   💰 ${slug}: $${totalEquity.toFixed(2)}`);
    } else {
      console.log(`   ⏩ ${slug}: no account note found`);
    }
  }
}

// --- Counters ---
let successCount = 0;
let errorCount = 0;
const allOtherDescriptions = new Map(); // account -> Set of descriptions
const importedNames = [];
const vaultCommit = noCommit ? null : prepareVaultCommit();

// --- Determine files to process ---
let filesToProcess = [];

if (isBatch) {
  if (!existsSync(IMPORTS_DIR)) {
    console.error('❌ Imports folder not found:', IMPORTS_DIR);
    process.exit(1);
  }
  const allFiles = readdirSync(IMPORTS_DIR)
    .filter(f => f.endsWith('.csv') || f.endsWith('.xlsx'))
    .map(f => join(IMPORTS_DIR, f));

  if (allFiles.length === 0) {
    console.log('📭 No import files found in imports folder. Nothing to do.');
    process.exit(0);
  }

  // Split into CSV and XLSX
  filesToProcess = allFiles.filter(f => f.endsWith('.csv'));
  const xlsxFiles = allFiles.filter(f => f.endsWith('.xlsx'));

  const totalCount = allFiles.length;
  console.log(`\n📦 Batch mode: ${totalCount} file(s) found (${filesToProcess.length} CSV, ${xlsxFiles.length} XLSX)\n`);

  // Process investment XLSX files first
  for (const xlsxPath of xlsxFiles) {
    try {
      console.log(`\n${'─'.repeat(50)}`);
      console.log(`📂 Importing: ${basename(xlsxPath)}\n`);
      processInvestmentXlsx(xlsxPath);
      importedNames.push(basename(xlsxPath));
      if (doCleanup) {
        await trash(xlsxPath);
        console.log(`🗑️  Recycled: ${basename(xlsxPath)}`);
      }
      successCount++;
    } catch (err) {
      console.error(`\n❌ Failed: ${basename(xlsxPath)} — ${err.message}`);
      errorCount++;
    }
  }
} else {
  const csvArg = args.find(a => !a.startsWith('--') && args[args.indexOf(a) - 1] !== '--account');
  if (!csvArg) {
    console.error('❌ No CSV file specified. Use --batch or provide a file path.');
    process.exit(1);
  }
  const csvPath = resolve(csvArg);
  if (!existsSync(csvPath)) {
    console.error(`❌ File not found: ${csvPath}`);
    process.exit(1);
  }
  filesToProcess = [csvPath];
}

// --- Process each CSV file ---

for (const csvPath of filesToProcess) {
  try {
    console.log(`\n${'─'.repeat(50)}`);
    console.log(`📂 Importing: ${basename(csvPath)}\n`);

    const result = parseCSV(csvPath);
    console.log(`✅ Detected: ${result.bankName} (${result.bankKey})`);
    console.log(`   ${result.transactions.length} transactions found`);

    if (result.isInvestment) {
      console.log(`\n💰 Investment account — CSV shows activity only. Use XLSX import for balance snapshots.\n`);
    } else {
      // Determine account name: CLI override > config default > generic
      const accountName = accountOverride || result.defaultAccount || `${result.bankName} Account`;
      const accountSlug = slugify(accountName);
      console.log(`   Account: ${accountName}`);

      // Group transactions by month
      const byMonth = new Map();
      for (const tx of result.transactions) {
        const ym = extractYearMonth(tx.date);
        if (!byMonth.has(ym)) byMonth.set(ym, []);
        byMonth.get(ym).push(tx);
      }

      // Process each month
      for (const [yearMonth, transactions] of byMonth) {
        console.log(`\n📅 Processing: ${yearMonth}`);

        const categorized = {};
        let income = 0;
        let expenses = 0;

        for (const tx of transactions) {
          const category = tx.category || categorize(tx.description);
          const isTransfer = (category === 'transfers' || category === 'mortgage');

          if (tx.amount > 0) {
            // Count as income only if it's not a transfer (e.g., credit card payment)
            if (!isTransfer) income += tx.amount;
          } else {
            // Count as expense only if it's not a transfer
            if (!isTransfer) expenses += Math.abs(tx.amount);

            // ALWAYS write category notes for negative amounts, including transfers
            if (!categorized[category]) {
              categorized[category] = { total: 0, count: 0, descriptions: [] };
            }
            categorized[category].total += Math.abs(tx.amount);
            categorized[category].count += 1;
            // Track descriptions for 'other' review
            if (category === 'other') {
              const desc = tx.description.trim();
              if (!categorized[category].descriptions.includes(desc)) {
                categorized[category].descriptions.push(desc);
              }
              // Also collect globally
              if (!allOtherDescriptions.has(accountName)) {
                allOtherDescriptions.set(accountName, new Set());
              }
              allOtherDescriptions.get(accountName).add(desc);
            }
          }
        }

        // Write category notes
        const catResult = writeCategoryNotes(yearMonth, accountName, categorized);
        for (const file of catResult.written) {
          console.log(`   ✅ Written: ${file}`);
        }
        for (const msg of catResult.skipped) {
          console.log(`   ⏩ ${msg}`);
        }

        // Write rollup note
        const closingBalance = transactions[transactions.length - 1]?.balance ?? null;
        const rollupResult = writeRollupNote(yearMonth, accountName, income, expenses, closingBalance);
        if (rollupResult.written) {
          console.log(`   ✅ Rollup: ${rollupResult.written}`);
        }
        if (rollupResult.skipped) {
          console.log(`   ⏩ ${rollupResult.skipped}`);
        }
      }

      // Update account balance
      if (result.closingBalance !== null) {
        const lastDate = result.latestDate || (result.transactions.length > 0 ? result.transactions[0].date : '');
        const updated = updateAccountBalance(accountSlug, result.closingBalance, lastDate);
        if (updated) {
          console.log(`\n💰 Updated ${accountSlug} balance: $${result.closingBalance.toFixed(2)} (as of ${lastDate})`);
        }
      }
    }

    importedNames.push(basename(csvPath));

    // Cleanup if requested
    if (doCleanup) {
      await trash(csvPath);
      console.log(`🗑️  Recycled: ${basename(csvPath)}`);
    }

    successCount++;

  } catch (err) {
    console.error(`\n❌ Failed: ${basename(csvPath)} — ${err.message}`);
    errorCount++;
  }
}

// --- Regenerate dashboard ---
console.log(`\n${'─'.repeat(50)}`);
console.log('📊 Regenerating dashboard...');
generateDashboard();
console.log('✅ Dashboard written to: output/dashboard.html');

// --- Snapshot net worth ---
const snap = snapshotNetWorth();
console.log(`📸 Net worth snapshot: $${snap.netWorth.toLocaleString('en-CA', { minimumFractionDigits: 2 })}`);

// --- Commit changed notes to the vault's git repo ---
if (importedNames.length > 0) {
  const message = importedNames.length === 1
    ? `Import ${importedNames[0]}`
    : `Import ${importedNames.length} files: ${importedNames.join(', ')}`;
  commitVault(vaultCommit, message);
}

// --- "Other" review summary ---
if (allOtherDescriptions.size > 0) {
  console.log(`\n${'─'.repeat(50)}`);
  console.log('⚠️  UNCATEGORIZED "OTHER" EXPENSES — Review needed:\n');
  for (const [account, descriptions] of allOtherDescriptions) {
    console.log(`  📋 ${account}:`);
    for (const desc of descriptions) {
      console.log(`     • ${desc}`);
    }
  }
  console.log(`\n   → Add keywords to config/categories.json to categorize these.`);
}

// --- Summary ---
console.log(`\n🎉 Import complete! ${successCount} succeeded, ${errorCount} failed.\n`);
if (errorCount > 0) process.exit(1);

