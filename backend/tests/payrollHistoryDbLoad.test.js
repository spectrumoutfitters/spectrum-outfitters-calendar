import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

/**
 * Load loadAllPayrollHistoryFromDb without importing utils/payrollHistoryRecords.js.
 * That module opens SQLite at import time through database/db.js.
 */
function loadAllPayrollHistoryFromDbLoader(db) {
  const src = fs.readFileSync(path.join(here, '../utils/payrollHistoryRecords.js'), 'utf8');

  const loadSig = 'export async function loadAllPayrollHistoryFromDb() {';
  const loadStart = src.indexOf(loadSig);
  if (loadStart < 0) throw new Error(`missing ${loadSig}`);

  const loadBody = src
    .slice(loadStart, endOfBrace(src, loadStart + loadSig.length - 1))
    .replace(/^export /m, '');

  if (
    !loadBody.includes('payload_json') ||
    !loadBody.includes('payroll_system_pay_history') ||
    !loadBody.includes('JSON.parse')
  ) {
    throw new Error('slice missed the history table read or payload parse');
  }
  if (
    loadBody.includes('loadMergedPayrollHistory') ||
    loadBody.includes('mergeImportPayrollHistory') ||
    loadBody.includes('replaceAllPayrollHistoryInDb') ||
    loadBody.includes('BEGIN TRANSACTION')
  ) {
    throw new Error('slice pulled in neighboring payroll history helpers');
  }

  return new Function('db', `${loadBody}\nreturn loadAllPayrollHistoryFromDb;\n`)(db);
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

function normalizeSql(sql) {
  return String(sql).replace(/\s+/g, ' ').trim().toUpperCase();
}

function createFakeDb(rows, { fail } = {}) {
  const calls = [];
  return {
    calls,
    async allAsync(sql) {
      calls.push(String(sql));
      if (fail) throw new Error('sqlite busy');
      const normalized = normalizeSql(sql);
      if (
        !normalized.includes('PAYROLL_SYSTEM_PAY_HISTORY') ||
        !normalized.includes('PAYLOAD_JSON')
      ) {
        throw new Error(`unexpected sql: ${sql}`);
      }
      return rows.map((row) => ({ ...row }));
    },
  };
}

function recordById(records, id) {
  return records.find((record) => record.id === id);
}

describe('loadAllPayrollHistoryFromDb', () => {
  it('returns parsed payroll records from stored payload_json rows', async () => {
    const first = {
      id: 'pay-42',
      employee: { id: 'employee-42' },
      processedDate: '2026-07-10',
      grossPay: 1250,
    };
    const second = {
      id: 'pay-9',
      employee: { id: 'employee-9' },
      processedDate: '2026-07-17',
      grossPay: 800,
    };
    const db = createFakeDb([
      { payload_json: JSON.stringify(first) },
      { payload_json: JSON.stringify(second) },
    ]);
    const loadAllPayrollHistoryFromDb = loadAllPayrollHistoryFromDbLoader(db);

    const records = await loadAllPayrollHistoryFromDb();

    assert.equal(records.length, 2);
    assert.deepEqual(recordById(records, 'pay-42'), first);
    assert.deepEqual(recordById(records, 'pay-9'), second);
    assert.equal(db.calls.length, 1);
  });

  it('skips a corrupt payload_json row and still returns neighboring valid records', async () => {
    const before = {
      id: 'pay-1',
      employee: { id: 'employee-1' },
      processedDate: '2026-07-03',
      grossPay: 510,
    };
    const after = {
      id: 'pay-3',
      employee: { id: 'employee-3' },
      processedDate: '2026-07-17',
      grossPay: 640,
    };
    const db = createFakeDb([
      { payload_json: JSON.stringify(before) },
      { payload_json: '{not-json' },
      { payload_json: JSON.stringify(after) },
    ]);
    const loadAllPayrollHistoryFromDb = loadAllPayrollHistoryFromDbLoader(db);

    const records = await loadAllPayrollHistoryFromDb();

    assert.equal(records.length, 2);
    assert.deepEqual(recordById(records, 'pay-1'), before);
    assert.deepEqual(recordById(records, 'pay-3'), after);
    assert.equal(
      records.some((record) => record == null),
      false
    );
  });

  it('returns an empty list when the history query fails', async () => {
    const db = createFakeDb([], { fail: true });
    const loadAllPayrollHistoryFromDb = loadAllPayrollHistoryFromDbLoader(db);

    const records = await loadAllPayrollHistoryFromDb();

    assert.deepEqual(records, []);
    assert.equal(db.calls.length, 1);
  });
});
