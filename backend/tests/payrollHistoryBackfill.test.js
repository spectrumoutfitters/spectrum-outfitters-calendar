import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

/**
 * Load runPayrollHistoryBackfillFromFile without importing utils/payrollHistoryRecords.js.
 * That module opens SQLite at import time through database/db.js.
 */
function runPayrollHistoryBackfillFromFileLoader(deps) {
  const src = fs.readFileSync(path.join(here, '../utils/payrollHistoryRecords.js'), 'utf8');

  const countSig = 'export async function countPayrollHistoryInDb() {';
  const countStart = src.indexOf(countSig);
  if (countStart < 0) throw new Error(`missing ${countSig}`);
  const countBody = src
    .slice(countStart, endOfBrace(src, countStart + countSig.length - 1))
    .replace(/^export /m, '');

  const backfillSig = 'export async function runPayrollHistoryBackfillFromFile() {';
  const backfillStart = src.indexOf(backfillSig);
  if (backfillStart < 0) throw new Error(`missing ${backfillSig}`);
  const backfillBody = src
    .slice(backfillStart, endOfBrace(src, backfillStart + backfillSig.length - 1))
    .replace(/^export /m, '');

  if (
    !countBody.includes('payroll_system_pay_history') ||
    !countBody.includes('COUNT') ||
    !countBody.includes('getAsync')
  ) {
    throw new Error('slice missed the payroll history count query');
  }
  if (
    !backfillBody.includes('countPayrollHistoryInDb') ||
    !backfillBody.includes('readPayrollHistoryFromAnyPath') ||
    !backfillBody.includes('replaceAllPayrollHistoryInDb')
  ) {
    throw new Error('slice missed the backfill count, file read, or database replace');
  }
  if (
    countBody.includes('replaceAllPayrollHistoryInDb') ||
    countBody.includes('runPayrollHistoryBackfillFromFile') ||
    backfillBody.includes('mergeImportPayrollHistory') ||
    backfillBody.includes('syncPayrollHistoryFromFile') ||
    backfillBody.includes('BEGIN TRANSACTION') ||
    backfillBody.includes('loadMergedPayrollHistory')
  ) {
    throw new Error('slice pulled in neighboring payroll history helpers');
  }

  return new Function(
    'db',
    'readPayrollHistoryFromAnyPath',
    'replaceAllPayrollHistoryInDb',
    `${countBody}\n${backfillBody}\nreturn runPayrollHistoryBackfillFromFile;\n`
  )(deps.db, deps.readPayrollHistoryFromAnyPath, deps.replaceAllPayrollHistoryInDb);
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

function createHarness({ dbCount = 0, fileRecords = [] } = {}) {
  const calls = [];
  let replaced = null;
  let fileReads = 0;

  const db = {
    async getAsync(sql) {
      calls.push(String(sql));
      const normalized = normalizeSql(sql);
      if (
        !normalized.includes('PAYROLL_SYSTEM_PAY_HISTORY') ||
        !normalized.includes('COUNT')
      ) {
        throw new Error(`unexpected sql: ${sql}`);
      }
      return { c: dbCount };
    },
  };

  const runPayrollHistoryBackfillFromFile = runPayrollHistoryBackfillFromFileLoader({
    db,
    readPayrollHistoryFromAnyPath() {
      fileReads += 1;
      return {
        records: fileRecords.map((record) => ({ ...record })),
        pathUsed: '/virtual/payroll-backfill-test/payroll-history.json',
      };
    },
    async replaceAllPayrollHistoryInDb(records) {
      replaced = records.map((record) => ({ ...record }));
    },
  });

  return {
    runPayrollHistoryBackfillFromFile,
    calls,
    get replaced() {
      return replaced;
    },
    get fileReads() {
      return fileReads;
    },
  };
}

describe('runPayrollHistoryBackfillFromFile', () => {
  it('skips backfill when the database already has payroll history', async () => {
    const fileRecord = {
      id: 'pay-file',
      employee: { id: 'employee-file' },
      processedDate: '2026-07-03',
      grossPay: 510,
    };
    const harness = createHarness({ dbCount: 1, fileRecords: [fileRecord] });

    const result = await harness.runPayrollHistoryBackfillFromFile();

    assert.deepEqual(result, { skipped: true, count: 0 });
    assert.equal(harness.replaced, null);
    assert.equal(harness.calls.length, 1);
  });

  it('skips backfill when the database is empty and the file has no records', async () => {
    const harness = createHarness({ dbCount: 0, fileRecords: [] });

    const result = await harness.runPayrollHistoryBackfillFromFile();

    assert.deepEqual(result, { skipped: true, count: 0 });
    assert.equal(harness.replaced, null);
    assert.equal(harness.fileReads, 1);
  });

  it('copies file-backed payroll history into an empty database', async () => {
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
    const harness = createHarness({ dbCount: 0, fileRecords: [first, second] });

    const result = await harness.runPayrollHistoryBackfillFromFile();

    assert.deepEqual(result, { skipped: false, count: 2 });
    assert.deepEqual(harness.replaced, [first, second]);
    assert.equal(harness.fileReads, 1);
  });
});
