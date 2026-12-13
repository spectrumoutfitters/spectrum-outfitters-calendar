import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const COUNTER_KEY = 'crm_next_invoice_number';

/**
 * Load nextInvoiceNumber without importing crm.js.
 * That module opens SQLite and starts the ShopMonkey backfill worker.
 * The signature has no parameters, so the body brace is the `{` at the end.
 */
function loadNextInvoiceNumber(db) {
  const src = fs.readFileSync(path.join(here, '../routes/crm.js'), 'utf8');
  const signature = 'async function nextInvoiceNumber() {';
  const start = src.indexOf(signature);
  if (start < 0) throw new Error(`missing ${signature}`);
  const body = src.slice(start, endOfBrace(src, start + signature.length - 1));

  if (!body.includes(COUNTER_KEY) || !body.includes('app_settings')) {
    throw new Error('slice missed the invoice counter');
  }
  if (
    body.includes('router.post') ||
    body.includes('recalcInvoiceTotals') ||
    body.includes('function toInt') ||
    body.includes('function cleanStr') ||
    body.includes('crm_invoices')
  ) {
    throw new Error('slice pulled in neighboring CRM helpers');
  }

  return new Function(
    'db',
    body + '\nreturn nextInvoiceNumber;\n'
  )(db);
}

function endOfBrace(src, open) {
  let depth = 0;
  let quote = null;
  for (let i = open; i < src.length; i++) {
    const ch = src[i];
    if (quote) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (quote === '`' && ch === '$' && src[i + 1] === '{') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '/' && src[i + 1] === '/') {
      const nl = src.indexOf('\n', i);
      i = nl === -1 ? src.length : nl;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  throw new Error('unterminated function');
}

function compact(sql) {
  return String(sql).replace(/\s+/g, ' ').trim();
}

function splitCsv(inner) {
  return inner.split(',').map((part) => part.trim().toLowerCase());
}

function insertBinding(sql, params) {
  const text = compact(sql);
  const matched = text.match(/INSERT\s+INTO\s+app_settings\s*\(([^)]*)\)\s*VALUES\s*\(([^)]*)\)/i);
  assert.ok(matched, 'counter seed inserts into app_settings');
  const columns = splitCsv(matched[1]);
  const values = splitCsv(matched[2]);
  assert.equal(columns.length, values.length, 'insert columns and values must line up');
  const row = {};
  let paramIndex = 0;
  values.forEach((token, index) => {
    if (token === '?') {
      row[columns[index]] = params[paramIndex];
      paramIndex += 1;
    } else {
      row[columns[index]] = token.replace(/^['"]|['"]$/g, '');
    }
  });
  assert.equal(paramIndex, params?.length ?? 0, 'every bound insert value must belong to a named column');
  return row;
}

function updateBinding(sql, params) {
  const text = compact(sql);
  assert.match(text, /UPDATE\s+app_settings\s+SET/i);
  const whereSplit = text.split(/\bWHERE\b/i);
  assert.equal(whereSplit.length, 2, 'counter update must name the settings key');
  const setPart = whereSplit[0].replace(/^.*\bSET\s+/i, '');
  const row = {};
  let paramIndex = 0;
  for (const assignment of setPart.split(',').map((part) => part.trim()).filter(Boolean)) {
    const matched = assignment.match(/^([a-z_]+)\s*=\s*(.+)$/i);
    assert.ok(matched, `unparsed assignment ${assignment}`);
    const column = matched[1].toLowerCase();
    const raw = matched[2].trim();
    if (raw === '?') {
      row[column] = params[paramIndex];
      paramIndex += 1;
    }
  }
  const where = {};
  const whereRe = /([a-z_]+)\s*=\s*\?/gi;
  let whereMatch;
  while ((whereMatch = whereRe.exec(whereSplit[1]))) {
    where[whereMatch[1].toLowerCase()] = params[paramIndex];
    paramIndex += 1;
  }
  assert.equal(paramIndex, params?.length ?? 0, 'every bound update value must belong to a named column');
  return { set: row, where };
}

function replacesExisting(sql) {
  const text = compact(sql);
  return /\bOR\s+REPLACE\b/i.test(text) || /\bREPLACE\s+INTO\b/i.test(text) || /DO\s+UPDATE/i.test(text);
}

function createDb({ value, failSeed = false } = {}) {
  const rows = new Map();
  if (value !== undefined) rows.set(COUNTER_KEY, String(value));
  const db = {
    async runAsync(sql, params = []) {
      const text = compact(sql);
      if (/INSERT\s+INTO\s+app_settings/i.test(text)) {
        if (failSeed) return Promise.reject(new Error('settings unavailable'));
        const row = insertBinding(sql, params);
        const key = String(row.key);
        if (!rows.has(key) || replacesExisting(text)) rows.set(key, String(row.value));
        return { changes: 1 };
      }
      if (/UPDATE\s+app_settings/i.test(text)) {
        const { set, where } = updateBinding(sql, params);
        const key = String(where.key);
        if (rows.has(key) && Object.prototype.hasOwnProperty.call(set, 'value')) {
          rows.set(key, String(set.value));
        }
        return { changes: rows.has(key) ? 1 : 0 };
      }
      return { changes: 0 };
    },
    async getAsync(sql, params = []) {
      const text = compact(sql);
      if (!/app_settings/i.test(text)) return undefined;
      const key = params.length ? params[0] : (text.match(/key\s*=\s*'([^']+)'/i) || [])[1];
      if (key == null || !rows.has(String(key))) return undefined;
      return { value: rows.get(String(key)) };
    },
  };
  return { db, rows };
}

describe('nextInvoiceNumber', () => {
  it('issues 1000 on a fresh counter and 1001 on the next invoice', async () => {
    const { db, rows } = createDb();
    const nextInvoiceNumber = loadNextInvoiceNumber(db);
    assert.equal(await nextInvoiceNumber(), '1000');
    assert.equal(await nextInvoiceNumber(), '1001');
    assert.equal(rows.get(COUNTER_KEY), '1002');
  });

  it('keeps an existing counter instead of seeding 1000 again', async () => {
    const { db, rows } = createDb({ value: '5000' });
    const nextInvoiceNumber = loadNextInvoiceNumber(db);
    assert.equal(await nextInvoiceNumber(), '5000');
    assert.equal(rows.get(COUNTER_KEY), '5001');
  });

  it('falls back to 1000 when the stored counter is not a number', async () => {
    const { db, rows } = createDb({ value: 'pending' });
    const nextInvoiceNumber = loadNextInvoiceNumber(db);
    assert.equal(await nextInvoiceNumber(), '1000');
    assert.equal(rows.get(COUNTER_KEY), '1001');
  });

  it('floors a fractional counter', async () => {
    const { db, rows } = createDb({ value: '2500.8' });
    const nextInvoiceNumber = loadNextInvoiceNumber(db);
    assert.equal(await nextInvoiceNumber(), '2500');
    assert.equal(rows.get(COUNTER_KEY), '2501');
  });

  it('does not issue invoice number 0', async () => {
    const { db, rows } = createDb({ value: '0' });
    const nextInvoiceNumber = loadNextInvoiceNumber(db);
    assert.equal(await nextInvoiceNumber(), '1');
    assert.equal(rows.get(COUNTER_KEY), '2');
  });

  it('still returns 1000 when the seed insert fails and no counter exists', async () => {
    const { db } = createDb({ failSeed: true });
    const nextInvoiceNumber = loadNextInvoiceNumber(db);
    assert.equal(await nextInvoiceNumber(), '1000');
  });
});
