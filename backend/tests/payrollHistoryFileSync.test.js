import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

/**
 * Load syncPayrollHistoryFromFile without importing utils/payrollHistoryRecords.js.
 * That module opens SQLite at import time through database/db.js.
 */
function syncPayrollHistoryFromFileLoader(deps) {
  const src = fs.readFileSync(path.join(here, '../utils/payrollHistoryRecords.js'), 'utf8');

  const syncSig = 'export async function syncPayrollHistoryFromFile() {';
  const syncStart = src.indexOf(syncSig);
  if (syncStart < 0) throw new Error(`missing ${syncSig}`);
  const syncBody = src
    .slice(syncStart, endOfBrace(src, syncStart + syncSig.length - 1))
    .replace(/^export /m, '');

  if (
    !syncBody.includes('readPayrollHistoryFromAnyPath') ||
    !syncBody.includes('countPayrollHistoryInDb') ||
    !syncBody.includes('mergeImportPayrollHistory')
  ) {
    throw new Error('slice missed the file read, database count, or merge import');
  }
  if (
    syncBody.includes('runPayrollHistoryBackfillFromFile') ||
    syncBody.includes('replaceAllPayrollHistoryInDb') ||
    syncBody.includes('loadMergedPayrollHistory') ||
    syncBody.includes('BEGIN TRANSACTION') ||
    syncBody.includes('writeFileSync')
  ) {
    throw new Error('slice pulled in neighboring payroll history helpers');
  }

  return new Function(
    'readPayrollHistoryFromAnyPath',
    'countPayrollHistoryInDb',
    'mergeImportPayrollHistory',
    `${syncBody}\nreturn syncPayrollHistoryFromFile;\n`
  )(deps.readPayrollHistoryFromAnyPath, deps.countPayrollHistoryInDb, deps.mergeImportPayrollHistory);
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

function createHarness({ fileRecords = [], dbCount = 0, mergeResult = { imported: 0, total: 0 } } = {}) {
  let fileReads = 0;
  let countCalls = 0;
  let merged = null;

  const syncPayrollHistoryFromFile = syncPayrollHistoryFromFileLoader({
    readPayrollHistoryFromAnyPath() {
      fileReads += 1;
      return {
        records: Array.isArray(fileRecords)
          ? fileRecords.map((record) => ({ ...record }))
          : fileRecords,
        pathUsed: '/virtual/payroll-file-sync-test/payroll-history.json',
      };
    },
    async countPayrollHistoryInDb() {
      countCalls += 1;
      return dbCount;
    },
    async mergeImportPayrollHistory(records) {
      merged = records.map((record) => ({ ...record }));
      return { ...mergeResult };
    },
  });

  return {
    syncPayrollHistoryFromFile,
    get fileReads() {
      return fileReads;
    },
    get countCalls() {
      return countCalls;
    },
    get merged() {
      return merged;
    },
  };
}

describe('syncPayrollHistoryFromFile', () => {
  it('returns the current database count when the payroll file has no records', async () => {
    const harness = createHarness({ fileRecords: [], dbCount: 4 });

    const result = await harness.syncPayrollHistoryFromFile();

    assert.deepEqual(result, { imported: 0, total: 4, sourceCount: 0 });
    assert.equal(harness.merged, null);
    assert.equal(harness.fileReads, 1);
    assert.equal(harness.countCalls, 1);
  });

  it('treats a non-array file payload as an empty source and keeps the database count', async () => {
    const harness = createHarness({ fileRecords: null, dbCount: 2 });

    const result = await harness.syncPayrollHistoryFromFile();

    assert.deepEqual(result, { imported: 0, total: 2, sourceCount: 0 });
    assert.equal(harness.merged, null);
    assert.equal(harness.countCalls, 1);
  });

  it('merges file records and reports imported, total, and source count', async () => {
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
    const harness = createHarness({
      fileRecords: [first, second],
      dbCount: 7,
      mergeResult: { imported: 1, total: 8 },
    });

    const result = await harness.syncPayrollHistoryFromFile();

    assert.deepEqual(result, { imported: 1, total: 8, sourceCount: 2 });
    assert.deepEqual(harness.merged, [first, second]);
    assert.equal(harness.fileReads, 1);
  });

  it('still reports source count when every file record is already stored', async () => {
    const existing = {
      id: 'pay-42',
      employee: { id: 'employee-42' },
      processedDate: '2026-07-10',
      grossPay: 1250,
    };
    const harness = createHarness({
      fileRecords: [existing],
      dbCount: 3,
      mergeResult: { imported: 0, total: 3 },
    });

    const result = await harness.syncPayrollHistoryFromFile();

    assert.deepEqual(result, { imported: 0, total: 3, sourceCount: 1 });
    assert.deepEqual(harness.merged, [existing]);
  });
});
