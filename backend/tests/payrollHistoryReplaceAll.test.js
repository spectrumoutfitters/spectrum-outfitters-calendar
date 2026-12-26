import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

/**
 * Load replaceAllPayrollHistoryInDb without importing utils/payrollHistoryRecords.js.
 * That module opens SQLite at import time through database/db.js.
 */
function replaceAllPayrollHistoryInDbLoader(db) {
  const src = fs.readFileSync(path.join(here, '../utils/payrollHistoryRecords.js'), 'utf8');

  const stableSig = 'export function stablePayrollRecordId(rec) {';
  const replaceSig = 'export async function replaceAllPayrollHistoryInDb(records) {';
  const stableStart = src.indexOf(stableSig);
  const replaceStart = src.indexOf(replaceSig);
  if (stableStart < 0) throw new Error(`missing ${stableSig}`);
  if (replaceStart < 0) throw new Error(`missing ${replaceSig}`);

  const stableBody = src
    .slice(stableStart, endOfBrace(src, stableStart + stableSig.length - 1))
    .replace(/^export /m, '');
  const replaceBody = src
    .slice(replaceStart, endOfBrace(src, replaceStart + replaceSig.length - 1))
    .replace(/^export /m, '');

  if (
    !replaceBody.includes('BEGIN') ||
    !replaceBody.includes('DELETE FROM payroll_system_pay_history') ||
    !replaceBody.includes('INSERT INTO payroll_system_pay_history') ||
    !replaceBody.includes('ROLLBACK') ||
    !replaceBody.includes('COMMIT') ||
    !replaceBody.includes('stablePayrollRecordId')
  ) {
    throw new Error('slice missed the transaction, table write, or record id');
  }
  if (
    replaceBody.includes('loadMergedPayrollHistory') ||
    replaceBody.includes('mergeImportPayrollHistory') ||
    replaceBody.includes('loadAllPayrollHistoryFromDb') ||
    stableBody.includes('payload_json')
  ) {
    throw new Error('slice pulled in neighboring payroll history helpers');
  }

  return new Function(
    'db',
    `${stableBody}\n${replaceBody}\nreturn replaceAllPayrollHistoryInDb;\n`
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

function createFakeDb(initialRows = []) {
  let rows = initialRows.map((row) => ({ ...row }));
  let snapshot = null;
  const calls = [];

  return {
    calls,
    rows: () => rows.map((row) => ({ ...row })),
    payloads: () => rows.map((row) => JSON.parse(row.payload_json)),
    async runAsync(sql, params = []) {
      calls.push({ sql, params: [...params] });
      const normalized = normalizeSql(sql);

      if (normalized.startsWith('BEGIN')) {
        snapshot = rows.map((row) => ({ ...row }));
        return { changes: 0 };
      }
      if (normalized === 'COMMIT') {
        snapshot = null;
        return { changes: 0 };
      }
      if (normalized === 'ROLLBACK') {
        if (snapshot) rows = snapshot.map((row) => ({ ...row }));
        snapshot = null;
        return { changes: 0 };
      }
      if (normalized.startsWith('DELETE FROM PAYROLL_SYSTEM_PAY_HISTORY')) {
        rows = [];
        return { changes: initialRows.length };
      }
      if (normalized.startsWith('INSERT INTO PAYROLL_SYSTEM_PAY_HISTORY')) {
        const [id, payloadJson] = params;
        if (this.failWhen && this.failWhen({ id, payloadJson, rows })) {
          throw new Error('sqlite busy');
        }
        if (id == null || String(id).trim() === '') {
          throw new Error('NOT NULL constraint failed: payroll_system_pay_history.id');
        }
        if (rows.some((row) => row.id === id)) {
          throw new Error('UNIQUE constraint failed: payroll_system_pay_history.id');
        }
        rows.push({ id, payload_json: payloadJson });
        return { changes: 1 };
      }
      throw new Error(`unexpected sql: ${sql}`);
    },
  };
}

function payloadsByProcessedDate(payloads) {
  return [...payloads].sort((a, b) =>
    String(a.processedDate || '').localeCompare(String(b.processedDate || ''))
  );
}

describe('replaceAllPayrollHistoryInDb', () => {
  it('replaces every stored row with the given records', async () => {
    const stale = {
      id: 'stale-1',
      employee: { id: 'employee-1' },
      processedDate: '2026-06-26',
      grossPay: 300,
    };
    const keptShape = {
      id: 'pay-42',
      employee: { id: 'employee-42' },
      processedDate: '2026-07-10',
      grossPay: 1250,
    };
    const idLess = {
      employee: { id: 'employee-9' },
      processedDate: '2026-07-17',
      weekStart: '2026-07-13',
      grossPay: 800,
    };

    const db = createFakeDb([
      { id: stale.id, payload_json: JSON.stringify(stale) },
    ]);
    const replaceAllPayrollHistoryInDb = replaceAllPayrollHistoryInDbLoader(db);

    await replaceAllPayrollHistoryInDb([keptShape, idLess]);

    const storedRows = db.rows();
    const stored = payloadsByProcessedDate(db.payloads());
    assert.equal(stored.length, 2);
    assert.deepEqual(stored[0], keptShape);
    assert.deepEqual(stored[1], idLess);
    assert.equal(
      stored.some((record) => record.id === 'stale-1'),
      false
    );
    assert.equal(
      storedRows.every((row) => typeof row.id === 'string' && row.id.trim() !== ''),
      true
    );
    assert.equal(
      storedRows.some((row) => row.id === 'pay-42'),
      true
    );
    assert.equal(
      db.calls.some((call) => normalizeSql(call.sql).startsWith('BEGIN')),
      true
    );
    assert.equal(
      db.calls.some((call) => normalizeSql(call.sql) === 'COMMIT'),
      true
    );
  });

  it('clears the table when the replacement list is empty', async () => {
    const existing = {
      id: 'pay-7',
      employee: { id: 'employee-7' },
      processedDate: '2026-07-03',
      grossPay: 400,
    };
    const db = createFakeDb([
      { id: existing.id, payload_json: JSON.stringify(existing) },
    ]);
    const replaceAllPayrollHistoryInDb = replaceAllPayrollHistoryInDbLoader(db);

    await replaceAllPayrollHistoryInDb([]);

    assert.deepEqual(db.rows(), []);
    assert.equal(
      db.calls.some((call) =>
        normalizeSql(call.sql).startsWith('DELETE FROM PAYROLL_SYSTEM_PAY_HISTORY')
      ),
      true
    );
  });

  it('rolls back the previous rows when an insert fails after the delete', async () => {
    const first = {
      id: 'keep-a',
      employee: { id: 'employee-a' },
      processedDate: '2026-07-03',
      grossPay: 510,
    };
    const second = {
      id: 'keep-b',
      employee: { id: 'employee-b' },
      processedDate: '2026-07-10',
      grossPay: 620,
    };
    const incomingOk = {
      id: 'new-1',
      employee: { id: 'employee-1' },
      processedDate: '2026-07-17',
      grossPay: 700,
    };
    const incomingFail = {
      id: 'new-2',
      employee: { id: 'employee-2' },
      processedDate: '2026-07-24',
      grossPay: 710,
    };

    const db = createFakeDb([
      { id: first.id, payload_json: JSON.stringify(first) },
      { id: second.id, payload_json: JSON.stringify(second) },
    ]);
    db.failWhen = ({ id }) => id === 'new-2';
    const replaceAllPayrollHistoryInDb = replaceAllPayrollHistoryInDbLoader(db);

    await assert.rejects(
      () => replaceAllPayrollHistoryInDb([incomingOk, incomingFail]),
      /sqlite busy/
    );

    const stored = payloadsByProcessedDate(db.payloads());
    assert.equal(stored.length, 2);
    assert.deepEqual(stored[0], first);
    assert.deepEqual(stored[1], second);
    assert.equal(
      stored.some((record) => record.id === 'new-1' || record.id === 'new-2'),
      false
    );
    assert.equal(
      db.calls.some((call) => normalizeSql(call.sql) === 'ROLLBACK'),
      true
    );
  });
});
