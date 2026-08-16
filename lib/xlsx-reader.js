/**
 * Minimal, dependency-free XLSX reader.
 *
 * Replaces the `xlsx` npm package, whose npm-published line is frozen at 0.18.5
 * and carries unpatched advisories (GHSA-4r6h-8v6p-xvw6 prototype pollution,
 * GHSA-5pgg-2g8v-p4x9 ReDoS). Ledger only needs to pull a handful of labelled
 * balance columns out of a single sheet, so it reads that narrow slice itself
 * rather than depending on a full spreadsheet engine.
 *
 * An .xlsx file is a ZIP archive of XML parts. This reads the central
 * directory, inflates the parts it needs, and pulls out cell values.
 *
 * Supported: shared strings, inline strings, numbers, booleans, deflated and
 * stored entries. Not supported: formulas (the cached value is used), styles,
 * date formatting (dates come back as Excel serial numbers), ZIP64, encryption.
 */

import { readFileSync } from 'fs';
import { inflateRawSync } from 'zlib';

const EOCD_SIG = 0x06054b50;
const CENTRAL_SIG = 0x02014b50;

/**
 * Locate the End of Central Directory record and read the archive's entry table.
 */
function readCentralDirectory(buf) {
  // The EOCD sits at the end, after an optional comment of up to 65535 bytes.
  let eocd = -1;
  const minStart = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= minStart; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      eocd = i;
      break;
    }
  }
  if (eocd === -1) throw new Error('Not a valid XLSX file (no ZIP end-of-central-directory record).');

  const entryCount = buf.readUInt16LE(eocd + 10);
  const centralOffset = buf.readUInt32LE(eocd + 16);
  if (centralOffset === 0xffffffff) throw new Error('ZIP64 archives are not supported.');

  const entries = new Map();
  let p = centralOffset;
  for (let i = 0; i < entryCount; i++) {
    if (buf.readUInt32LE(p) !== CENTRAL_SIG) break;
    const method = buf.readUInt16LE(p + 10);
    const compressedSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    entries.set(name, { method, compressedSize, localOffset });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

/**
 * Inflate a single archive entry to a string.
 */
function readEntry(buf, entries, name) {
  const entry = entries.get(name);
  if (!entry) return null;

  // The local header repeats the name and carries its own extra-field length,
  // which can differ from the central directory's.
  const lh = entry.localOffset;
  const nameLen = buf.readUInt16LE(lh + 26);
  const extraLen = buf.readUInt16LE(lh + 28);
  const start = lh + 30 + nameLen + extraLen;
  const raw = buf.subarray(start, start + entry.compressedSize);

  if (entry.method === 0) return raw.toString('utf8');
  if (entry.method === 8) return inflateRawSync(raw).toString('utf8');
  throw new Error(`Unsupported ZIP compression method ${entry.method} for ${name}`);
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decodeXML(s) {
  return s.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (match, code) => {
    if (code[0] === '#') {
      const cp = code[1] === 'x' || code[1] === 'X'
        ? parseInt(code.slice(2), 16)
        : parseInt(code.slice(1), 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : match;
    }
    return ENTITIES[code] ?? match;
  });
}

/**
 * Concatenate every <t> run inside a fragment (handles rich-text runs).
 */
function textRuns(fragment) {
  let out = '';
  const re = /<t\b[^>]*>([\s\S]*?)<\/t>|<t\b[^>]*\/>/g;
  let m;
  while ((m = re.exec(fragment)) !== null) {
    if (m[1] !== undefined) out += decodeXML(m[1]);
  }
  return out;
}

/**
 * Parse xl/sharedStrings.xml into an indexed lookup table.
 */
function parseSharedStrings(xml) {
  if (!xml) return [];
  const strings = [];
  const re = /<si\b[^>]*>([\s\S]*?)<\/si>|<si\b[^>]*\/>/g;
  let m;
  while ((m = re.exec(xml)) !== null) {
    strings.push(m[1] === undefined ? '' : textRuns(m[1]));
  }
  return strings;
}

/**
 * Map sheet names to their part paths via the workbook and its relationships.
 */
function parseSheetIndex(workbookXml, relsXml) {
  const rels = new Map();
  // Writers differ on self-closing vs paired tags, so accept either form.
  const relRe = /<Relationship\b([^>]*?)(?:\/>|>)/g;
  let m;
  while ((m = relRe.exec(relsXml || '')) !== null) {
    const id = /\bId="([^"]*)"/.exec(m[1]);
    const target = /\bTarget="([^"]*)"/.exec(m[1]);
    if (id && target) {
      let path = decodeXML(target[1]);
      if (path.startsWith('/')) path = path.slice(1);
      else if (!path.startsWith('xl/')) path = `xl/${path}`;
      rels.set(id[1], path);
    }
  }

  const sheets = new Map();
  const sheetRe = /<sheet\b([^>]*?)(?:\/>|>)/g;
  while ((m = sheetRe.exec(workbookXml)) !== null) {
    const name = /\bname="([^"]*)"/.exec(m[1]);
    const rid = /\br:id="([^"]*)"/.exec(m[1]);
    if (name && rid && rels.has(rid[1])) {
      sheets.set(decodeXML(name[1]), rels.get(rid[1]));
    }
  }
  return sheets;
}

/**
 * Convert a cell reference's column letters to a zero-based index (A→0, AB→27).
 */
function columnIndex(ref) {
  const letters = /^([A-Z]+)/.exec(ref);
  if (!letters) return -1;
  let n = 0;
  for (const ch of letters[1]) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/**
 * Parse a worksheet into an array of rows, each a sparse array of cell values.
 */
function parseSheet(xml, sharedStrings) {
  const rows = [];
  const rowRe = /<row\b([^>]*)>([\s\S]*?)<\/row>|<row\b[^>]*\/>/g;
  const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;

  let rowMatch;
  while ((rowMatch = rowRe.exec(xml)) !== null) {
    const body = rowMatch[2];
    const cells = [];
    if (body) {
      let cellMatch;
      cellRe.lastIndex = 0;
      while ((cellMatch = cellRe.exec(body)) !== null) {
        const attrs = cellMatch[1] || '';
        const content = cellMatch[2] || '';
        const refMatch = /\br="([A-Z]+)\d+"/.exec(attrs);
        const idx = refMatch ? columnIndex(refMatch[1]) : cells.length;
        if (idx < 0) continue;

        const typeMatch = /\bt="([^"]*)"/.exec(attrs);
        const type = typeMatch ? typeMatch[1] : 'n';

        let value;
        if (type === 'inlineStr') {
          value = textRuns(content);
        } else {
          const vMatch = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(content);
          const raw = vMatch ? decodeXML(vMatch[1]) : '';
          if (raw === '') {
            value = undefined;
          } else if (type === 's') {
            value = sharedStrings[Number(raw)] ?? '';
          } else if (type === 'b') {
            value = raw === '1';
          } else if (type === 'str' || type === 'e') {
            value = raw;
          } else {
            const num = Number(raw);
            value = Number.isNaN(num) ? raw : num;
          }
        }
        if (value !== undefined) cells[idx] = value;
      }
    }
    rows.push(cells);
  }
  return rows;
}

/**
 * Turn a sparse row array into objects keyed by the first populated row's headers.
 * Mirrors the shape the importer previously got from XLSX.utils.sheet_to_json.
 */
function rowsToObjects(rows) {
  const headerIdx = rows.findIndex(r => r.some(v => v !== undefined && v !== ''));
  if (headerIdx === -1) return [];

  const headers = rows[headerIdx].map(h => (h === undefined ? '' : String(h).trim()));
  const out = [];
  for (let i = headerIdx + 1; i < rows.length; i++) {
    const row = rows[i];
    if (!row.some(v => v !== undefined && v !== '')) continue;
    const obj = Object.create(null);
    headers.forEach((header, col) => {
      if (!header) return;
      const value = row[col];
      if (value !== undefined && value !== '') obj[header] = value;
    });
    if (Object.keys(obj).length > 0) out.push(obj);
  }
  return out;
}

/**
 * Read an .xlsx file into { sheetName: rowObjects[] }.
 *
 * @param {string} filePath - Path to the .xlsx file
 * @returns {Record<string, object[]>}
 */
export function readWorkbook(filePath) {
  const buf = readFileSync(filePath);
  const entries = readCentralDirectory(buf);

  const workbookXml = readEntry(buf, entries, 'xl/workbook.xml');
  if (!workbookXml) throw new Error('Not a valid XLSX file (missing xl/workbook.xml).');

  const relsXml = readEntry(buf, entries, 'xl/_rels/workbook.xml.rels');
  const sharedStrings = parseSharedStrings(readEntry(buf, entries, 'xl/sharedStrings.xml'));
  const sheetIndex = parseSheetIndex(workbookXml, relsXml);

  const workbook = {};
  for (const [name, path] of sheetIndex) {
    const sheetXml = readEntry(buf, entries, path);
    workbook[name] = sheetXml ? rowsToObjects(parseSheet(sheetXml, sharedStrings)) : [];
  }
  return workbook;
}
