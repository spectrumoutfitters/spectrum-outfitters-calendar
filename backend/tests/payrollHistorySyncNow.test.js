import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const FROZEN_AT = '2027-01-02T05:00:00.000Z';
const STATUS_KEY = 'payroll_history_last_sync_status';

/**
 * Load runPayrollHistorySyncNow without importing utils/payrollHistoryAutoSync.js.
 * That module opens SQLite at import time through database/db.js.
 */
function payrollHistorySyncNowLoader(deps) {
  const src = fs.readFileSync(path.join(here, '../utils/payrollHistoryAutoSync.js'), 'utf8');

  const statusKey = sliceConstLine(src, "const STATUS_KEY = 'payroll_history_last_sync_status';");
  const setSetting = sliceFunction(src, 'async function setSetting(key, value) {');
  const setSyncStatus = sliceFunction(src, 'async function setSyncStatus(status) {');
  const run = sliceFunction(
    src,
    "export async function runPayrollHistorySyncNow(reason = 'manual') {"
  ).replace(/^export /m, '');

  if (
    !run.includes('syncPayrollHistoryFromFile') ||
    !run.includes('recordWeeklySplitPayRuns') ||
    !run.includes('setSyncStatus')
  ) {
    throw new Error('slice missed the file sync, split-run record, or status write');
  }
  if (
    run.includes('runPayrollHistoryAutoSyncIfDue') ||
    run.includes('startPayrollHistoryAutoSyncJob') ||
    run.includes('getTodayInHouston') ||
    run.includes('getHoustonDayOfWeek')
  ) {
    throw new Error('slice pulled in neighboring auto-sync helpers');
  }
  if (!setSetting.includes('INSERT INTO app_settings') || !setSetting.includes('ON CONFLICT')) {
    throw new Error('slice missed the app_settings upsert');
  }

  function FrozenDate() {
    return {
      toISOString() {
        return FROZEN_AT;
      }
    };
  }

  return new Function(
    'db',
    'syncPayrollHistoryFromFile',
    'recordWeeklySplitPayRuns',
    'Date',
    `${statusKey}\n${setSetting}\n${setSyncStatus}\n${run}\nreturn runPayrollHistorySyncNow;\n`
  )(deps.db, deps.syncPayrollHistoryFromFile, deps.recordWeeklySplitPayRuns, FrozenDate);
}

function sliceConstLine(src, line) {
  const start = src.indexOf(line);
  if (start < 0) throw new Error(`missing ${line}`);
  return src.slice(start, start + line.length);
}

function sliceFunction(src, sig) {
  const start = src.indexOf(sig);
  if (start < 0) throw new Error(`missing ${sig}`);
  return src.slice(start, endOfBrace(src, start + sig.length - 1));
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

function createHarness({
  syncResult = { imported: 2, total: 11, sourceCount: 4 },
  splitResult = { inserted: 3, weekEnding: '2026-12-26' },
  syncError = null,
  splitError = null
} = {}) {
  const store = new Map();
  const writes = [];
  const calls = [];

  const db = {
    async runAsync(sql, params = []) {
      const normalized = String(sql).replace(/\s+/g, ' ').trim();
      writes.push({ sql: normalized, params: [...params] });
      if (!/INSERT INTO app_settings/i.test(normalized)) {
        throw new Error(`unexpected sync-status SQL: ${normalized}`);
      }
      if (!/ON CONFLICT/i.test(normalized)) {
        throw new Error(`sync-status SQL lost upsert: ${normalized}`);
      }
      store.set(params[0], params[1]);
      return { changes: 1 };
    }
  };

  async function syncPayrollHistoryFromFile() {
    calls.push('syncPayrollHistoryFromFile');
    if (syncError) throw syncError;
    return syncResult;
  }

  async function recordWeeklySplitPayRuns() {
    calls.push('recordWeeklySplitPayRuns');
    if (splitError) throw splitError;
    return splitResult;
  }

  return { db, store, writes, calls, syncPayrollHistoryFromFile, recordWeeklySplitPayRuns };
}

function readStoredStatus(store) {
  const raw = store.get(STATUS_KEY);
  assert.equal(typeof raw, 'string');
  return JSON.parse(raw);
}

describe('runPayrollHistorySyncNow', () => {
  it('imports payroll history, records split runs, and stores the success status', async () => {
    const harness = createHarness();
    const runPayrollHistorySyncNow = payrollHistorySyncNowLoader(harness);

    const result = await runPayrollHistorySyncNow('manual_button');

    assert.deepEqual(harness.calls, ['syncPayrollHistoryFromFile', 'recordWeeklySplitPayRuns']);
    assert.deepEqual(result, {
      ok: true,
      reason: 'manual_button',
      at: FROZEN_AT,
      imported: 2,
      total: 11,
      sourceCount: 4,
      splitRunsInserted: 3,
      splitRunsWeekEnding: '2026-12-26'
    });
    assert.deepEqual(readStoredStatus(harness.store), result);
    assert.equal(harness.writes.length, 1);
    assert.equal(harness.writes[0].params[0], STATUS_KEY);
  });

  it('stores a failed status and rethrows when the file sync fails, without recording split runs', async () => {
    const syncError = new Error('ENOENT payroll-history.json');
    const harness = createHarness({ syncError });
    const runPayrollHistorySyncNow = payrollHistorySyncNowLoader(harness);

    await assert.rejects(() => runPayrollHistorySyncNow('scheduled_saturday'), syncError);

    assert.deepEqual(harness.calls, ['syncPayrollHistoryFromFile']);
    assert.deepEqual(readStoredStatus(harness.store), {
      ok: false,
      reason: 'scheduled_saturday',
      at: FROZEN_AT,
      error: 'ENOENT payroll-history.json'
    });
  });

  it('stores a failed status and rethrows when split-run recording fails after a successful import', async () => {
    const splitError = new Error('sqlite busy');
    const harness = createHarness({ splitError });
    const runPayrollHistorySyncNow = payrollHistorySyncNowLoader(harness);

    await assert.rejects(() => runPayrollHistorySyncNow('manual_button'), splitError);

    assert.deepEqual(harness.calls, ['syncPayrollHistoryFromFile', 'recordWeeklySplitPayRuns']);
    assert.deepEqual(readStoredStatus(harness.store), {
      ok: false,
      reason: 'manual_button',
      at: FROZEN_AT,
      error: 'sqlite busy'
    });
  });

  it('replaces the previous sync status on a later successful run', async () => {
    const harness = createHarness();
    harness.store.set(
      STATUS_KEY,
      JSON.stringify({ ok: false, reason: 'scheduled_saturday', error: 'old failure' })
    );
    const runPayrollHistorySyncNow = payrollHistorySyncNowLoader(harness);

    const result = await runPayrollHistorySyncNow('manual_button');

    assert.equal(result.ok, true);
    assert.deepEqual(readStoredStatus(harness.store), result);
    assert.equal(harness.store.size, 1);
  });
});
