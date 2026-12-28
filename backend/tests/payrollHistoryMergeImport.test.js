import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const VIRTUAL_ROOT = '/virtual/payroll-import-test';
const HISTORY_PATH = `${VIRTUAL_ROOT}/payroll-history.json`;

/**
 * Load mergeImportPayrollHistory without importing utils/payrollHistoryRecords.js.
 * That module opens SQLite at import time through database/db.js.
 */
function mergeImportPayrollHistoryLoader(deps) {
  const src = fs.readFileSync(path.join(here, '../utils/payrollHistoryRecords.js'), 'utf8');

  const idSig = 'export function stablePayrollRecordId(rec) {';
  const idStart = src.indexOf(idSig);
  if (idStart < 0) throw new Error(`missing ${idSig}`);
  const idBody = src
    .slice(idStart, endOfBrace(src, idStart + idSig.length - 1))
    .replace(/^export /m, '');

  const mergeSig = 'export async function mergeImportPayrollHistory(records) {';
  const mergeStart = src.indexOf(mergeSig);
  if (mergeStart < 0) throw new Error(`missing ${mergeSig}`);
  const mergeBody = src
    .slice(mergeStart, endOfBrace(src, mergeStart + mergeSig.length - 1))
    .replace(/^export /m, '');

  if (
    !mergeBody.includes('replaceAllPayrollHistoryInDb') ||
    !mergeBody.includes('writeFileSync') ||
    !mergeBody.includes('processedDate') ||
    !mergeBody.includes('loadAllPayrollHistoryFromDb') ||
    !mergeBody.includes('readPayrollHistoryFromAnyPath')
  ) {
    throw new Error('slice missed the import merge, history sources, or file write');
  }
  if (
    mergeBody.includes('BEGIN TRANSACTION') ||
    mergeBody.includes('loadMergedPayrollHistory') ||
    mergeBody.includes('syncPayrollHistoryFromFile') ||
    mergeBody.includes('runPayrollHistoryBackfillFromFile')
  ) {
    throw new Error('slice pulled in neighboring payroll history helpers');
  }

  return new Function(
    'path',
    'fs',
    'resolvePayrollHistoryJsonPathForWrite',
    'readPayrollHistoryFromAnyPath',
    'loadAllPayrollHistoryFromDb',
    'replaceAllPayrollHistoryInDb',
    `${idBody}\n${mergeBody}\nreturn mergeImportPayrollHistory;\n`
  )(
    deps.path,
    deps.fs,
    deps.resolvePayrollHistoryJsonPathForWrite,
    deps.readPayrollHistoryFromAnyPath,
    deps.loadAllPayrollHistoryFromDb,
    deps.replaceAllPayrollHistoryInDb
  );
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

function assertVirtualPath(target) {
  const resolved = String(target);
  if (!resolved.startsWith(VIRTUAL_ROOT)) {
    throw new Error(`refusing non-virtual payroll path: ${resolved}`);
  }
}

function createHarness({ fileRecords = [], dbRecords = [] } = {}) {
  const files = new Map();
  const dirs = new Set([VIRTUAL_ROOT]);
  const writes = [];
  let replaced = null;

  const fakeFs = {
    existsSync(target) {
      assertVirtualPath(target);
      return files.has(target) || dirs.has(target);
    },
    mkdirSync(target) {
      assertVirtualPath(target);
      dirs.add(target);
    },
    writeFileSync(target, content) {
      assertVirtualPath(target);
      const text = String(content);
      files.set(target, text);
      writes.push({ path: target, content: text });
    },
  };

  const mergeImportPayrollHistory = mergeImportPayrollHistoryLoader({
    path,
    fs: fakeFs,
    resolvePayrollHistoryJsonPathForWrite() {
      return HISTORY_PATH;
    },
    readPayrollHistoryFromAnyPath() {
      return { records: fileRecords.map((record) => ({ ...record })), pathUsed: HISTORY_PATH };
    },
    async loadAllPayrollHistoryFromDb() {
      return dbRecords.map((record) => ({ ...record }));
    },
    async replaceAllPayrollHistoryInDb(records) {
      replaced = records.map((record) => ({ ...record }));
    },
  });

  return {
    mergeImportPayrollHistory,
    writes,
    get replaced() {
      return replaced;
    },
    writtenRecords() {
      const raw = files.get(HISTORY_PATH);
      if (raw == null) return null;
      return JSON.parse(raw);
    },
  };
}

function recordById(records, id) {
  return records.find((record) => record.id === id);
}

function recordByEmployeeDate(records, employeeId, processedDate) {
  return records.find(
    (record) =>
      ((record.employee && record.employee.id) || record.employeeId) === employeeId &&
      record.processedDate === processedDate
  );
}

describe('mergeImportPayrollHistory', () => {
  it('returns zeros and writes nothing when the import list is empty or not an array', async () => {
    const harness = createHarness({
      fileRecords: [
        {
          id: 'pay-keep',
          employee: { id: 'employee-1' },
          processedDate: '2026-07-03',
          grossPay: 510,
        },
      ],
    });

    assert.deepEqual(await harness.mergeImportPayrollHistory([]), { imported: 0, total: 0 });
    assert.deepEqual(await harness.mergeImportPayrollHistory(null), { imported: 0, total: 0 });
    assert.deepEqual(await harness.mergeImportPayrollHistory({ records: [] }), {
      imported: 0,
      total: 0,
    });
    assert.equal(harness.replaced, null);
    assert.equal(harness.writes.length, 0);
  });

  it('imports a new paycheck and keeps existing file and database history', async () => {
    const fileOnly = {
      id: 'pay-file',
      employee: { id: 'employee-file' },
      processedDate: '2026-07-03',
      grossPay: 510,
    };
    const dbOnly = {
      id: 'pay-db',
      employee: { id: 'employee-db' },
      processedDate: '2026-07-10',
      grossPay: 800,
    };
    const incoming = {
      id: 'pay-new',
      employee: { id: 'employee-new' },
      processedDate: '2026-07-17',
      grossPay: 1250,
    };
    const harness = createHarness({ fileRecords: [fileOnly], dbRecords: [dbOnly] });

    const result = await harness.mergeImportPayrollHistory([incoming]);

    assert.equal(result.imported, 1);
    assert.equal(result.total, 3);
    assert.equal(harness.replaced.length, 3);
    assert.deepEqual(recordById(harness.replaced, 'pay-file'), fileOnly);
    assert.deepEqual(recordById(harness.replaced, 'pay-db'), dbOnly);
    assert.deepEqual(recordById(harness.replaced, 'pay-new'), incoming);

    const written = harness.writtenRecords();
    assert.equal(written.length, 3);
    assert.deepEqual(recordById(written, 'pay-file'), fileOnly);
    assert.deepEqual(recordById(written, 'pay-db'), dbOnly);
    assert.deepEqual(recordById(written, 'pay-new'), incoming);
    assert.equal(harness.writes[0].path, HISTORY_PATH);
  });

  it('skips an incoming paycheck whose id is already stored and keeps the original amount', async () => {
    const existing = {
      id: 'pay-42',
      employee: { id: 'employee-42' },
      processedDate: '2026-07-10',
      grossPay: 1250,
    };
    const duplicate = {
      id: 'pay-42',
      employee: { id: 'employee-42' },
      processedDate: '2026-07-24',
      grossPay: 9999,
    };
    const harness = createHarness({ dbRecords: [existing] });

    const result = await harness.mergeImportPayrollHistory([duplicate]);

    assert.equal(result.imported, 0);
    assert.equal(result.total, 1);
    assert.equal(harness.replaced.length, 1);
    assert.deepEqual(recordById(harness.replaced, 'pay-42'), existing);
    assert.deepEqual(recordById(harness.writtenRecords(), 'pay-42'), existing);
  });

  it('skips a legacy id-less paycheck with the same employee and processed date', async () => {
    const existing = {
      employee: { id: 'employee-9' },
      processedDate: '2026-07-17',
      grossPay: 800,
    };
    const duplicate = {
      employee: { id: 'employee-9' },
      processedDate: '2026-07-17',
      grossPay: 250,
    };
    const incomingNew = {
      employee: { id: 'employee-11' },
      processedDate: '2026-07-24',
      grossPay: 640,
    };
    const harness = createHarness({ fileRecords: [existing] });

    const result = await harness.mergeImportPayrollHistory([duplicate, incomingNew]);

    assert.equal(result.imported, 1);
    assert.equal(result.total, 2);
    assert.equal(harness.replaced.length, 2);
    assert.deepEqual(recordByEmployeeDate(harness.replaced, 'employee-9', '2026-07-17'), existing);
    assert.deepEqual(
      recordByEmployeeDate(harness.replaced, 'employee-11', '2026-07-24'),
      incomingNew
    );
    assert.equal(
      harness.replaced.some((record) => record.grossPay === 250),
      false
    );
  });
});
