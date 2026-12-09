import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

const TENDER_KEYS = ['credit_cards', 'checks', 'cash', 'zelle_ach', 'net_deposit'];

/**
 * Load the current-week daily sales block from the weekly P&L route
 * without importing compliance.js. That module opens SQLite.
 * The report grid reads these days in order, and the week total is their revenue.
 * Deposit is not sales: net_deposit stays off the revenue sum.
 */
function loadWeeklyPnlDailySales() {
  const src = fs.readFileSync(path.join(here, '../routes/compliance.js'), 'utf8');
  const startMarker = '// Revenue: one source per day';
  const start = src.indexOf(startMarker);
  if (start < 0) throw new Error(`missing ${startMarker}`);
  if (src.indexOf(startMarker, start + startMarker.length) >= 0) {
    throw new Error('weekly revenue marker is not unique');
  }
  const totalLine = 'const totalRevenue = dailySales.reduce';
  const totalAt = src.indexOf(totalLine, start);
  if (totalAt < 0) throw new Error(`missing ${totalLine}`);
  const semi = src.indexOf(';', totalAt);
  if (semi < 0) throw new Error('weekly revenue total has no semicolon');
  const slice = src.slice(start, semi + 1);

  if (
    !slice.includes('shopmonkey_daily_revenue') ||
    !slice.includes('processor_daily_revenue') ||
    !slice.includes('sales_daily_summary') ||
    !slice.includes('net_deposit') ||
    !slice.includes('!== undefined') ||
    !slice.includes('totalRevenue')
  ) {
    throw new Error('slice missed the weekly one-source-per-day sales merge');
  }
  if (
    slice.includes('calculateWeeklyPayroll') ||
    slice.includes('calculateWeeklyExpenses') ||
    slice.includes('prevWeekEnd') ||
    slice.includes('bank_transactions') ||
    slice.includes('getMissingDays') ||
    slice.includes('getCachedPnlWeekly')
  ) {
    throw new Error('slice pulled in neighboring weekly P&L logic');
  }

  return new Function(
    'db',
    'weekStart',
    'weekEndDate',
    'return (async () => {\n' +
      slice +
      '\nreturn { dailySales, totalRevenue };\n})();'
  );
}

const loadWeeklyPnlDailySalesFromRoute = loadWeeklyPnlDailySales();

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
}

function assertSourcesQueried(calls) {
  const sql = calls.map((call) => call.sql.toLowerCase()).join('\n');
  assert.match(sql, /shopmonkey_daily_revenue/);
  assert.match(sql, /processor_daily_revenue/);
  assert.match(sql, /sales_daily_summary/);
  const manualQuery = calls.find((call) => call.sql.toLowerCase().includes('sales_daily_summary'));
  for (const column of ['gross_sales', 'check_amount', 'cash_amount', 'zelle_ach_amount', 'net_deposit']) {
    assert.ok(manualQuery.sql.includes(column), `manual sales query must include ${column}`);
  }
}

function assertDay(row, expected) {
  assert.equal(row.date, expected.date);
  assert.equal(row.revenue, expected.revenue);
  assert.equal(row.source, expected.source);
  if (expected.source === 'manual') {
    for (const key of TENDER_KEYS) {
      assert.equal(row[key], expected[key]);
    }
    return;
  }
  for (const key of TENDER_KEYS) {
    assert.equal(row[key], undefined);
  }
}

describe('weekly P&L current-week daily sales', () => {
  const start = '2026-04-13';
  const end = '2026-04-17';

  it('counts only ShopMonkey when that day also has processor and manual sales', async () => {
    const store = revenueDb({
      shopmonkey: [{ date: '2026-04-16', revenue: '100.50' }],
      processor: [
        { date: '2026-04-16', revenue: 40 },
        { date: '2026-04-14', revenue: 25 },
      ],
      manual: [
        {
          sale_date: '2026-04-16',
          gross_sales: 80,
          check_amount: 1,
          cash_amount: 1,
          zelle_ach_amount: 1,
          net_deposit: 500,
        },
        {
          sale_date: '2026-04-15',
          gross_sales: '10.00',
          check_amount: null,
          cash_amount: '3.50',
          zelle_ach_amount: '1.25',
          net_deposit: '40.00',
        },
      ],
    });

    const result = await loadWeeklyPnlDailySalesFromRoute(store.db, start, end);

    assertWindow(store.calls, start, end);
    assertSourcesQueried(store.calls);
    assert.deepEqual(
      result.dailySales.map((day) => day.date),
      ['2026-04-14', '2026-04-15', '2026-04-16']
    );
    assert.equal(result.totalRevenue, 140.25);
    assertDay(result.dailySales[0], {
      date: '2026-04-14',
      revenue: 25,
      source: 'processor',
    });
    assertDay(result.dailySales[1], {
      date: '2026-04-15',
      revenue: 14.75,
      source: 'manual',
      credit_cards: 10,
      checks: 0,
      cash: 3.5,
      zelle_ach: 1.25,
      net_deposit: 40,
    });
    assertDay(result.dailySales[2], {
      date: '2026-04-16',
      revenue: 100.5,
      source: 'shopmonkey',
    });
  });

  it('treats a stored zero as present so a later source is not added for that day', async () => {
    const shopmonkeyZero = revenueDb({
      shopmonkey: [{ date: '2026-04-14', revenue: 0 }],
      processor: [{ date: '2026-04-14', revenue: 500 }],
      manual: [
        {
          sale_date: '2026-04-14',
          gross_sales: 80,
          check_amount: 0,
          cash_amount: 0,
          zelle_ach_amount: 0,
          net_deposit: 80,
        },
      ],
    });
    const fromShopmonkey = await loadWeeklyPnlDailySalesFromRoute(shopmonkeyZero.db, start, end);
    assert.equal(fromShopmonkey.totalRevenue, 0);
    assert.equal(fromShopmonkey.dailySales.length, 1);
    assertDay(fromShopmonkey.dailySales[0], {
      date: '2026-04-14',
      revenue: 0,
      source: 'shopmonkey',
    });

    const processorZero = revenueDb({
      processor: [{ date: '2026-04-15', revenue: 0 }],
      manual: [
        {
          sale_date: '2026-04-15',
          gross_sales: 80,
          check_amount: 0,
          cash_amount: 0,
          zelle_ach_amount: 0,
          net_deposit: 10,
        },
      ],
    });
    const fromProcessor = await loadWeeklyPnlDailySalesFromRoute(processorZero.db, start, end);
    assert.equal(fromProcessor.totalRevenue, 0);
    assert.equal(fromProcessor.dailySales.length, 1);
    assertDay(fromProcessor.dailySales[0], {
      date: '2026-04-15',
      revenue: 0,
      source: 'processor',
    });
  });

  it('sums card, check, cash, and Zelle for a manual day and leaves the deposit out of revenue', async () => {
    const store = revenueDb({
      manual: [
        {
          sale_date: '2026-04-16',
          gross_sales: '90.00',
          check_amount: '0.25',
          cash_amount: 0,
          zelle_ach_amount: '2.00',
          net_deposit: '50.00',
        },
      ],
    });
    const result = await loadWeeklyPnlDailySalesFromRoute(store.db, start, end);

    assert.equal(result.totalRevenue, 92.25);
    assert.equal(result.dailySales.length, 1);
    assertDay(result.dailySales[0], {
      date: '2026-04-16',
      revenue: 92.25,
      source: 'manual',
      credit_cards: 90,
      checks: 0.25,
      cash: 0,
      zelle_ach: 2,
      net_deposit: 50,
    });
    assertSourcesQueried(store.calls);
  });

  it('falls through when ShopMonkey or the processor query fails, and still fails if manual sales fail', async () => {
    const shopmonkeyDown = revenueDb({
      shopmonkey: new Error('shopmonkey unavailable'),
      processor: [{ date: '2026-04-14', revenue: 40 }],
      manual: [
        {
          sale_date: '2026-04-14',
          gross_sales: 10,
          check_amount: 0,
          cash_amount: 0,
          zelle_ach_amount: 0,
          net_deposit: 10,
        },
      ],
    });
    const fromProcessor = await loadWeeklyPnlDailySalesFromRoute(shopmonkeyDown.db, start, end);
    assert.equal(fromProcessor.totalRevenue, 40);
    assert.equal(fromProcessor.dailySales.length, 1);
    assertDay(fromProcessor.dailySales[0], {
      date: '2026-04-14',
      revenue: 40,
      source: 'processor',
    });

    const processorDown = revenueDb({
      processor: new Error('processor unavailable'),
      manual: [
        {
          sale_date: '2026-04-14',
          gross_sales: '8.00',
          check_amount: '1.00',
          cash_amount: '0.50',
          zelle_ach_amount: '0.25',
          net_deposit: '7.00',
        },
      ],
    });
    const fromManual = await loadWeeklyPnlDailySalesFromRoute(processorDown.db, start, end);
    assert.equal(fromManual.totalRevenue, 9.75);
    assert.equal(fromManual.dailySales.length, 1);
    assertDay(fromManual.dailySales[0], {
      date: '2026-04-14',
      revenue: 9.75,
      source: 'manual',
      credit_cards: 8,
      checks: 1,
      cash: 0.5,
      zelle_ach: 0.25,
      net_deposit: 7,
    });

    const manualDown = revenueDb({
      shopmonkey: [{ date: '2026-04-14', revenue: 100 }],
      manual: new Error('sales summary unavailable'),
    });
    await assert.rejects(
      () => loadWeeklyPnlDailySalesFromRoute(manualDown.db, start, end),
      /sales summary unavailable/
    );
  });

  it('returns no sales when every source is empty', async () => {
    const store = revenueDb();
    const result = await loadWeeklyPnlDailySalesFromRoute(store.db, start, end);
    assert.equal(result.totalRevenue, 0);
    assert.deepEqual(result.dailySales, []);
    assertWindow(store.calls, start, end);
    assertSourcesQueried(store.calls);
  });
});
