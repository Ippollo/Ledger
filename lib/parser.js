import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const banksConfig = JSON.parse(readFileSync(join(__dirname, '..', 'config', 'banks.json'), 'utf-8'));

/**
 * Parse a CSV string into an array of objects using the first row as headers.
 * Handles multi-line quoted fields (e.g., Scotia Visa's Filter column).
 */
function parseCSVString(content) {
  const records = [];
  let current = '';
  let inQuotes = false;
  const fields = [];

  // Split into logical records handling multi-line quoted fields
  for (let i = 0; i < content.length; i++) {
    const ch = content[i];
    if (ch === '"') {
      if (inQuotes && content[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      fields.push(current.trim());
      current = '';
    } else if ((ch === '\n' || ch === '\r') && !inQuotes) {
      if (ch === '\r' && content[i + 1] === '\n') i++;
      fields.push(current.trim());
      current = '';
      if (fields.some(f => f !== '')) {
        records.push([...fields]);
      }
      fields.length = 0;
    } else {
      current += ch;
    }
  }
  // Last field/record
  fields.push(current.trim());
  if (fields.some(f => f !== '')) {
    records.push([...fields]);
  }

  if (records.length < 2) return { headers: [], rows: [] };

  const headers = records[0];
  const rows = [];
  for (let i = 1; i < records.length; i++) {
    const row = {};
    headers.forEach((h, idx) => {
      row[h] = records[i][idx] || '';
    });
    rows.push(row);
  }
  return { headers, rows };
}

/**
 * Detect which bank format matches the CSV headers.
 * When multiple banks share headers, uses typeContains to disambiguate by row data.
 */
function detectBank(headers, rows) {
  const headerSet = new Set(headers.map(h => h.trim()));
  const candidates = [];

  for (const [key, bank] of Object.entries(banksConfig)) {
    const expected = bank.detect.headers;
    if (expected.every(h => headerSet.has(h))) {
      candidates.push({ key, bank });
    }
  }

  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0];

  // Multiple matches — disambiguate using typeContains
  for (const candidate of candidates) {
    const typeField = candidate.bank.detect.typeContains;
    if (typeField && rows.length > 0) {
      const typeCol = rows[0]['Type'] || '';
      if (typeCol.toUpperCase().includes(typeField)) {
        return candidate;
      }
    }
  }

  // Fallback: first candidate without typeContains requirement
  return candidates.find(c => !c.bank.detect.typeContains) || candidates[0];
}

/**
 * Normalize a row from any bank format into a standard transaction object.
 * Returns: { date, description, amount, balance?, category?, isInvestment, meta }
 */
function normalizeRow(row, bank) {
  const mapping = bank.mapping;

  if (bank.isInvestment) {
    return {
      date: row[mapping.date] || '',
      description: row[mapping.description] || '',
      amount: parseFloat(row[mapping.amount]?.replace(/[,$]/g, '') || '0'),
      symbol: row[mapping.symbol] || '',
      action: row[mapping.action] || '',
      quantity: parseFloat(row[mapping.quantity] || '0'),
      price: parseFloat(row[mapping.price]?.replace(/[,$]/g, '') || '0'),
      currency: row[mapping.currency] || 'CAD',
      accountType: row[mapping.accountType] || '',
      isInvestment: true,
    };
  }

  let amount = 0;
  if (mapping.amount) {
    amount = parseFloat(row[mapping.amount]?.replace(/[,$]/g, '') || '0');
    // Credit cards: positive = charge (expense), needs sign flip
    if (bank.signConvention === 'credit-card') {
      amount = -amount;
    }
  } else if (mapping.withdrawal && mapping.deposit) {
    const withdrawal = parseFloat(row[mapping.withdrawal]?.replace(/[,$]/g, '') || '0');
    const deposit = parseFloat(row[mapping.deposit]?.replace(/[,$]/g, '') || '0');
    amount = deposit > 0 ? deposit : -withdrawal;
  } else if (mapping.debit && mapping.credit) {
    const debit = parseFloat(row[mapping.debit]?.replace(/[,$]/g, '') || '0');
    const credit = parseFloat(row[mapping.credit]?.replace(/[,$]/g, '') || '0');
    amount = credit > 0 ? credit : -debit;
  }

  const balance = mapping.balance
    ? parseFloat(row[mapping.balance]?.replace(/[,$]/g, '') || '0')
    : null;

  // Normalize date to YYYY-MM-DD
  let rawDate = row[mapping.date] || '';
  if (bank.dateFormat === 'MM/DD/YYYY' && rawDate.match(/^\d{2}\/\d{2}\/\d{4}$/)) {
    const parts = rawDate.split('/');
    rawDate = `${parts[2]}-${parts[0]}-${parts[1]}`;
  } else if (bank.dateFormat === 'DD/MM/YYYY' && rawDate.match(/^\d{2}\/\d{2}\/\d{4}$/)) {
    const parts = rawDate.split('/');
    rawDate = `${parts[2]}-${parts[1]}-${parts[0]}`;
  }

  return {
    date: rawDate,
    description: row[mapping.description] || '',
    amount,
    balance,
    category: row[mapping.category] || null,
    isInvestment: false,
  };
}

/**
 * Parse a CSV file and return normalized transactions with bank metadata.
 *
 * @param {string} filePath - Path to the CSV file
 * @returns {{ bankKey: string, bankName: string, transactions: object[], isInvestment: boolean, closingBalance: number|null }}
 */
export function parseCSV(filePath) {
  const content = readFileSync(filePath, 'utf-8');
  const { headers, rows } = parseCSVString(content);

  if (headers.length === 0) {
    throw new Error(`Empty CSV file: ${filePath}`);
  }

  const detected = detectBank(headers, rows);
  if (!detected) {
    throw new Error(
      `Unrecognized CSV format.\n` +
      `  Found columns: ${headers.join(', ')}\n` +
      `  Expected one of:\n` +
      Object.entries(banksConfig)
        .map(([key, bank]) => `    ${bank.name}: ${bank.detect.headers.join(', ')}`)
        .join('\n')
    );
  }

  const { key, bank } = detected;

  // Filter out metadata rows (e.g., Scotia Visa's filter row with empty date)
  let filteredRows = rows;
  if (bank.skipEmptyDate) {
    const dateCol = bank.mapping.date;
    filteredRows = rows.filter(row => row[dateCol] && row[dateCol].trim() !== '');
  }

  const transactions = filteredRows.map(row => normalizeRow(row, bank));

  // Get closing balance from the most recent transaction's balance column
  let closingBalance = null;
  let latestDate = '';

  if (transactions.length > 0) {
    // Find latest date for "as of"
    const dates = transactions.map(t => t.date).filter(Boolean).sort();
    latestDate = dates[dates.length - 1];

    if (!bank.isInvestment) {
      // Find the transaction with the latest date that has a balance
      const txnsWithBalance = transactions
        .filter(t => t.balance !== null && t.date)
        .sort((a, b) => a.date.localeCompare(b.date));
      if (txnsWithBalance.length > 0) {
        closingBalance = txnsWithBalance[txnsWithBalance.length - 1].balance;
      }
      // If no balance column exists, skip — user will update manually
    }
  }

  return {
    bankKey: key,
    bankName: bank.name,
    defaultAccount: bank.defaultAccount || null,
    transactions,
    isInvestment: bank.isInvestment || false,
    closingBalance,
    latestDate,
  };
}
