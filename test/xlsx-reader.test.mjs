/**
 * Tests for the dependency-free XLSX reader.
 *
 * The fixtures were produced by SheetJS, and the expectations below were
 * captured from SheetJS's own sheet_to_json output before the dependency was
 * removed — so this locks in the behaviour the importer used to rely on.
 *
 * Run: node --test test/
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readWorkbook } from '../lib/xlsx-reader.js';

const FIXTURES = dirname(fileURLToPath(import.meta.url));
const INVESTMENT = join(FIXTURES, 'sample-investment-summary.xlsx');
const EDGE_CASES = join(FIXTURES, 'sample-xlsx-edge-cases.xlsx');

test('reads an investment summary the way the importer expects', () => {
  const wb = readWorkbook(INVESTMENT);

  // Rows are null-prototype by design, so spread into plain objects to compare.
  assert.deepEqual(wb['Investment Summary'].map(r => ({ ...r })), [
    { 'Account Type': 'TFSA', 'Total Equity': 45230.18, Currency: 'CAD' },
    { 'Account Type': 'RRSP', 'Total Equity': 112004.5, Currency: 'CAD' },
    { 'Account Type': 'Margin', 'Total Equity': -1250.75, Currency: 'CAD' },
  ]);
});

test('balances come back as numbers, negatives intact', () => {
  const rows = readWorkbook(INVESTMENT)['Investment Summary'];

  assert.equal(typeof rows[0]['Total Equity'], 'number');
  assert.equal(rows[2]['Total Equity'], -1250.75);
  assert.equal(rows[0]['Total Equity'].toFixed(2), '45230.18');
});

test('sheet lookup distinguishes present from absent', () => {
  const wb = readWorkbook(INVESTMENT);

  assert.ok(Array.isArray(wb['Investment Summary']));
  assert.equal(wb['No Such Sheet'], undefined);
});

test('decodes XML entities, unicode, and quoted text', () => {
  const rows = readWorkbook(EDGE_CASES)['Summary'];

  assert.equal(rows[0]['Account Type'], 'TFSA & RRSP');
  assert.equal(rows[0]['Note'], 'a < b > c');
  assert.equal(rows[1]['Account Type'], 'Café "Joint"');
  assert.equal(rows[2]['Note'], "O'Brien <script>");
});

test('omits empty cells rather than emitting blanks', () => {
  const rows = readWorkbook(EDGE_CASES)['Summary'];

  assert.equal('Note' in rows[1], false);
});

test('reads booleans and exposes every sheet', () => {
  const wb = readWorkbook(EDGE_CASES);

  assert.deepEqual(Object.keys(wb).sort(), ['Other', 'Summary']);
  assert.equal(wb['Summary'][0]['Active'], true);
  assert.equal(wb['Summary'][1]['Active'], false);
});

test('rows are prototype-less, so spreadsheet text cannot reach Object keys', () => {
  const rows = readWorkbook(INVESTMENT)['Investment Summary'];

  assert.equal(Object.getPrototypeOf(rows[0]), null);
  assert.equal(rows[0]['constructor'], undefined);
});

test('rejects a non-XLSX file with a clear message', () => {
  assert.throws(
    () => readWorkbook(join(FIXTURES, 'sample-bank-export.csv')),
    /valid XLSX/,
  );
});
