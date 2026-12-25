import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

const FILE_PATH = '/tmp/payroll-history-fixture.json';

/**
 * Load loadMergedPayrollHistory without importing utils/payrollHistoryRecords.js.
 * That module opens SQLite at import time through database/db.js.
 */
function loadMergedPayrollHistoryLoader(readPayrollHistoryFromAnyPath, loadAllPayrollHistoryFromDb) {
  const src = fs.readFileSync(path.join(here, '../utils/payrollHistoryRecords.js'), 'utf8');

  const stableSig = 'export function stablePayrollRecordId(rec) {';
  const mergeSig = 'export async function loadMergedPayrollHistory() {';
  const stableStart = src.indexOf(stableSig);
  const mergeStart = src.indexOf(mergeSig);
  if (stableStart < 0) throw new Error(`missing ${stableSig}`);
  if (mergeStart < 0) throw new Error(`missing ${mergeSig}`);

  const stableBody = src
    .slice(stableStart, endOfBrace(src, stableStart + stableSig.length - 1))
    .replace(/^export /m, '');
  const mergeBody = src
    .slice(mergeStart, endOfBrace(src, mergeStart + mergeSig.length - 1))
    .replace(/^export /m, '');

  if (
    !mergeBody.includes('readPayrollHistoryFromAnyPath') ||
    !mergeBody.includes('loadAllPayrollHistoryFromDb') ||
    !mergeBody.includes('stablePayrollRecordId')
  ) {
    throw new Error('slice missed the file reader, the database loader, or the record id');
  }
  if (
    mergeBody.includes('mergeImportPayrollHistory') ||
    mergeBody.includes('replaceAllPayrollHistoryInDb') ||
    mergeBody.includes('BEGIN TRANSACTION') ||
    stableBody.includes('payload_json')
  ) {
    throw new Error('slice pulled in neighboring payroll history writers');
  }

  return new Function(
    'readPayrollHistoryFromAnyPath',
    'loadAllPayrollHistoryFromDb',
    `${stableBody}\n${mergeBody}\nreturn loadMergedPayrollHistory;\n`
  )(readPayrollHistoryFromAnyPath, loadAllPayrollHistoryFromDb);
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

function recordById(records, id) {
  return records.find((record) => record.id === id);
}

describe('loadMergedPayrollHistory', () => {
  it('lets the database copy win when the file and database share an id', async () => {
    const fileOnly = {
      id: 'file-only-7',
      employee: { id: 'employee-7' },
      processedDate: '2026-07-03',
      grossPay: 400,
    };
    const sharedFile = {
      id: 'shared-42',
      employee: { id: 'employee-42' },
      processedDate: '2026-07-10',
      grossPay: 1000,
    };
    const sharedDb = {
      id: 'shared-42',
      employee: { id: 'employee-42' },
      processedDate: '2026-07-10',
      grossPay: 1250,
    };
    const dbOnly = {
      id: 'db-only-9',
      employee: { id: 'employee-9' },
      processedDate: '2026-07-17',
      grossPay: 800,
    };
    const dbOnlySecond = {
      id: 'db-only-11',
      employee: { id: 'employee-11' },
      processedDate: '2026-07-24',
      grossPay: 650,
    };

    const loadMergedPayrollHistory = loadMergedPayrollHistoryLoader(
      () => ({ records: [fileOnly, sharedFile], pathUsed: FILE_PATH }),
      async () => [sharedDb, dbOnly, dbOnlySecond]
    );

    const result = await loadMergedPayrollHistory();
    const ids = result.records.map((record) => record.id).sort();

    assert.deepEqual(ids, ['db-only-11', 'db-only-9', 'file-only-7', 'shared-42']);
    assert.equal(recordById(result.records, 'shared-42').grossPay, 1250);
    assert.equal(recordById(result.records, 'file-only-7').grossPay, 400);
    assert.equal(recordById(result.records, 'db-only-9').grossPay, 800);
    assert.equal(recordById(result.records, 'db-only-11').grossPay, 650);
    assert.equal(result.pathUsed, FILE_PATH);
    assert.equal(result.fileCount, 2);
    assert.equal(result.dbCount, 3);
  });

  it('collapses id-less copies of the same employee week and keeps the database row', async () => {
    const fileLegacy = {
      employee: { id: 'employee-42' },
      processedDate: '2026-07-10',
      weekStart: '2026-07-06',
      grossPay: 900,
    };
    const dbLegacy = {
      employee: { id: 'employee-42' },
      processedDate: '2026-07-10',
      weekStart: '2026-07-06',
      grossPay: 975,
    };

    const loadMergedPayrollHistory = loadMergedPayrollHistoryLoader(
      () => ({ records: [fileLegacy], pathUsed: FILE_PATH }),
      async () => [dbLegacy]
    );

    const result = await loadMergedPayrollHistory();

    assert.equal(result.records.length, 1);
    assert.equal(result.records[0].grossPay, 975);
    assert.equal(result.fileCount, 1);
    assert.equal(result.dbCount, 1);
  });

  it('returns an empty merge when both sources are empty', async () => {
    const loadMergedPayrollHistory = loadMergedPayrollHistoryLoader(
      () => ({ records: [], pathUsed: null }),
      async () => []
    );

    const result = await loadMergedPayrollHistory();

    assert.deepEqual(result.records, []);
    assert.equal(result.pathUsed, null);
    assert.equal(result.fileCount, 0);
    assert.equal(result.dbCount, 0);
  });
});
