import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

/**
 * Load getDailyRevenue without importing finance.js.
 * That module opens SQLite and starts payroll sync imports.
 * Cash flow and the forecast both use this total as weekly income.
 */
function loadGetDailyRevenue() {
  const src = fs.readFileSync(path.join(here, '../routes/finance.js'), 'utf8');
  const signature = 'async function getDailyRevenue(startDate, endDate) {';
  const start = src.indexOf(signature);
  if (start < 0) throw new Error(`missing ${signature}`);
  const body = src.slice(start, endOfBrace(src, start + signature.length - 1));

  if (
    !body.includes('shopmonkey_daily_revenue') ||
    !body.includes('processor_daily_revenue') ||
    !body.includes('sales_daily_summary') ||
    !body.includes('!== undefined')
  ) {
    throw new Error('slice missed the one-source-per-day revenue merge');
  }
  if (
    body.includes('function getWeeklyExpenses') ||
    body.includes('bank_transactions') ||
    body.includes('linearSlope') ||
    body.includes('dedupePayRecordsList')
  ) {
    throw new Error('slice pulled in neighboring finance helpers');
  }

  return new Function('db', `${body}\nreturn getDailyRevenue;`);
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

const createGetDailyRevenue = loadGetDailyRevenue();

function revenueDb({ shopmonkey = [], processor = [], manual = [] } = {}) {
  const calls = [];
  const db = {
    allAsync(sql, params) {
      calls.push({ sql, params });
      const compact = sql.toLowerCase();
      if (compact.includes('shopmonkey_daily_revenue')) return asPromise(shopmonkey);
      if (compact.includes('processor_daily_revenue')) return asPromise(processor);
      if (compact.includes('sales_daily_summary')) return asPromise(manual);
      return Promise.reject(new Error(`unexpected revenue query: ${sql}`));
    },
  };
  return { calls, db };
}

function asPromise(value) {
  if (value instanceof Error) return Promise.reject(value);
  return Promise.resolve(value);
}

function assertWindow(calls, start, end) {
  assert.ok(calls.length >= 1);
  for (const call of calls) {
    assert.deepEqual(call.params, [start, end]);
  }
  const sql = calls.map((call) => call.sql.toLowerCase()).join('\n');
  assert.match(sql, /shopmonkey_daily_revenue/);
  assert.match(sql, /processor_daily_revenue/);
  assert.match(sql, /sales_daily_summary/);
}

function byDate(result) {
  const indexed = {};
  for (const row of result.daily) {
    assert.equal(indexed[row.date], undefined);
    indexed[row.date] = { revenue: row.revenue, source: row.source };
  }
  const summed = Object.values(indexed).reduce((sum, row) => sum + row.revenue, 0);
  assert.equal(result.total, summed);
  return indexed;
}

describe('getDailyRevenue', () => {
  const start = '2026-04-13';
  const end = '2026-04-19';

  it('counts only ShopMonkey when that day also has processor and manual sales', async () => {
    const store = revenueDb({
      shopmonkey: [{ date: '2026-04-14', revenue: '100.50' }],
      processor: [
        { date: '2026-04-14', revenue: 40 },
        { date: '2026-04-15', revenue: 25 },
      ],
      manual: [
        { sale_date: '2026-04-14', total: 80 },
        { sale_date: '2026-04-16', total: 12.5 },
      ],
    });
    const getDailyRevenue = createGetDailyRevenue(store.db);

    const result = await getDailyRevenue(start, end);

    assertWindow(store.calls, start, end);
    assert.equal(result.total, 138);
    assert.deepEqual(byDate(result), {
      '2026-04-14': { revenue: 100.5, source: 'shopmonkey' },
      '2026-04-15': { revenue: 25, source: 'processor' },
      '2026-04-16': { revenue: 12.5, source: 'manual' },
    });
  });

  it('treats a stored zero as present so a later source is not added for that day', async () => {
    const shopmonkeyZero = revenueDb({
      shopmonkey: [{ date: '2026-04-14', revenue: 0 }],
      processor: [{ date: '2026-04-14', revenue: 500 }],
      manual: [{ sale_date: '2026-04-14', total: 80 }],
    });
    const fromShopmonkey = await createGetDailyRevenue(shopmonkeyZero.db)(start, end);
    assert.equal(fromShopmonkey.total, 0);
    assert.deepEqual(byDate(fromShopmonkey), {
      '2026-04-14': { revenue: 0, source: 'shopmonkey' },
    });

    const processorZero = revenueDb({
      processor: [{ date: '2026-04-15', revenue: 0 }],
      manual: [{ sale_date: '2026-04-15', total: 80 }],
    });
    const fromProcessor = await createGetDailyRevenue(processorZero.db)(start, end);
    assert.equal(fromProcessor.total, 0);
    assert.deepEqual(byDate(fromProcessor), {
      '2026-04-15': { revenue: 0, source: 'processor' },
    });
  });

  it('uses the manual tender total only when ShopMonkey and the processor have no row', async () => {
    const store = revenueDb({
      manual: [{ sale_date: '2026-04-16', total: '90.25' }],
    });
    const getDailyRevenue = createGetDailyRevenue(store.db);
    const result = await getDailyRevenue(start, end);

    assert.equal(result.total, 90.25);
    assert.deepEqual(byDate(result), {
      '2026-04-16': { revenue: 90.25, source: 'manual' },
    });
    const manualQuery = store.calls.find((call) => call.sql.toLowerCase().includes('sales_daily_summary'));
    for (const column of ['gross_sales', 'check_amount', 'cash_amount', 'zelle_ach_amount']) {
      assert.ok(manualQuery.sql.includes(column), `manual sales total must include ${column}`);
    }
  });

  it('falls through when ShopMonkey or the processor query fails, and still fails if manual sales fail', async () => {
    const shopmonkeyDown = revenueDb({
      shopmonkey: new Error('shopmonkey unavailable'),
      processor: [{ date: '2026-04-14', revenue: 40 }],
      manual: [{ sale_date: '2026-04-14', total: 10 }],
    });
    const fromProcessor = await createGetDailyRevenue(shopmonkeyDown.db)(start, end);
    assert.equal(fromProcessor.total, 40);
    assert.deepEqual(byDate(fromProcessor), {
      '2026-04-14': { revenue: 40, source: 'processor' },
    });

    const processorDown = revenueDb({
      processor: new Error('processor unavailable'),
      manual: [{ sale_date: '2026-04-14', total: 10 }],
    });
    const fromManual = await createGetDailyRevenue(processorDown.db)(start, end);
    assert.equal(fromManual.total, 10);
    assert.deepEqual(byDate(fromManual), {
      '2026-04-14': { revenue: 10, source: 'manual' },
    });

    const manualDown = revenueDb({
      shopmonkey: [{ date: '2026-04-14', revenue: 100 }],
      manual: new Error('sales summary unavailable'),
    });
    await assert.rejects(
      () => createGetDailyRevenue(manualDown.db)(start, end),
      /sales summary unavailable/
    );
  });

  it('returns no income when every source is empty', async () => {
    const store = revenueDb();
    const result = await createGetDailyRevenue(store.db)(start, end);
    assert.equal(result.total, 0);
    assert.deepEqual(result.daily, []);
    assertWindow(store.calls, start, end);
  });
});
