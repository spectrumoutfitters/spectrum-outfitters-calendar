import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { addDaysInHouston, getWeekStartHouston } from '../utils/appTimezone.js';

const here = path.dirname(fileURLToPath(import.meta.url));

/**
 * Load the previous-week revenue block from the weekly P&L route
 * without importing compliance.js. That module opens SQLite.
 * The dashboard "vs last week" percent uses this total, and the
 * block chooses the prior Houston Monday–Friday itself.
 * Cash-flow daily income and the current-week sales grid do not.
 */
function loadPreviousWeekRevenue() {
  const src = fs.readFileSync(path.join(here, '../routes/compliance.js'), 'utf8');
  const weekStartSig = 'function getWeekStart(weekEndingDate) {';
  const weekStartAt = src.indexOf(weekStartSig);
  if (weekStartAt < 0) throw new Error(`missing ${weekStartSig}`);
  if (src.indexOf(weekStartSig, weekStartAt + weekStartSig.length) >= 0) {
    throw new Error('getWeekStart is not unique');
  }
  const weekStartEnd = src.indexOf('\n}', weekStartAt);
  if (weekStartEnd < 0) throw new Error('getWeekStart has no closing brace');
  const weekStartFn = src.slice(weekStartAt, weekStartEnd + 2);

  const startMarker = '// Get previous week for comparison (previous Friday) in Houston';
  const start = src.indexOf(startMarker);
  if (start < 0) throw new Error(`missing ${startMarker}`);
  if (src.indexOf(startMarker, start + startMarker.length) >= 0) {
    throw new Error('previous-week marker is not unique');
  }
  const endMarker = 'prevRevenue += rev;';
  const endAt = src.indexOf(endMarker, start);
  if (endAt < 0) throw new Error(`missing ${endMarker}`);
  const close = src.indexOf('\n    }', endAt);
  if (close < 0) throw new Error('previous-week revenue loop has no closing brace');
  const slice = src.slice(start, close + '\n    }'.length);

  if (
    !slice.includes('addDaysInHouston') ||
    !slice.includes('getWeekStart(prevWeekEnd)') ||
    !slice.includes('shopmonkey_daily_revenue') ||
    !slice.includes('processor_daily_revenue') ||
    !slice.includes('sales_daily_summary') ||
    !slice.includes('!== undefined') ||
    !slice.includes('prevRevenue')
  ) {
    throw new Error('slice missed the previous-week revenue merge');
  }
  if (
    slice.includes('calculateWeeklyPayroll') ||
    slice.includes('calculateWeeklyExpenses') ||
    slice.includes('totalRevenue') ||
    slice.includes('dailySales') ||
    slice.includes('bank_transactions') ||
    slice.includes('getMissingDays') ||
    slice.includes('getCachedPnlWeekly') ||
    slice.includes('netProfitLoss')
  ) {
    throw new Error('slice pulled in neighboring weekly P&L logic');
  }
  if (!weekStartFn.includes('getWeekStartHouston(weekEndingDate)')) {
    throw new Error('getWeekStart no longer delegates to Houston week boundaries');
  }

  return new Function(
    'db',
    'weekEndDate',
    'addDaysInHouston',
    'getWeekStartHouston',
    'return (async () => {\n' +
      weekStartFn +
      '\n' +
      slice +
      '\nreturn { prevRevenue, prevWeekStart, prevWeekEnd };\n})();'
  );
}

const loadPreviousWeekRevenueFromRoute = loadPreviousWeekRevenue();

function revenueDb({ window, shopmonkey = [], processor = [], manual = [], wrong } = {}) {
  const calls = [];
  const db = {
    allAsync(sql, params) {
      const bound = Array.isArray(params) ? [...params] : params;
      calls.push({ sql, params: bound });
      const compact = sql.toLowerCase();
      const onWindow = Boolean(window) && bound[0] === window[0] && bound[1] === window[1];
      const source = onWindow || !wrong ? { shopmonkey, processor, manual } : wrong;
      const rows = {
        shopmonkey: source.shopmonkey ?? [],
        processor: source.processor ?? [],
        manual: source.manual ?? [],
      };
      if (compact.includes('shopmonkey_daily_revenue')) return asPromise(rows.shopmonkey);
      if (compact.includes('processor_daily_revenue')) return asPromise(rows.processor);
      if (compact.includes('sales_daily_summary')) return asPromise(rows.manual);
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

function assertManualTenders(calls) {
  const manualQuery = calls.find((call) => call.sql.toLowerCase().includes('sales_daily_summary'));
  assert.ok(manualQuery, 'previous week must query manual sales');
  for (const column of ['gross_sales', 'check_amount', 'cash_amount', 'zelle_ach_amount']) {
    assert.ok(manualQuery.sql.includes(column), `manual sales query must include ${column}`);
  }
}

function run(db, weekEndDate) {
  return loadPreviousWeekRevenueFromRoute(db, weekEndDate, addDaysInHouston, getWeekStartHouston);
}

describe('weekly P&L previous-week revenue', () => {
  const weekEnd = '2026-04-17';
  const prevStart = '2026-04-06';
  const prevEnd = '2026-04-10';
  const currentWeek = { shopmonkey: [{ date: '2026-04-16', revenue: 9999 }] };

  it('sums the prior Houston week and does not use the week being reported', async () => {
    const store = revenueDb({
      window: [prevStart, prevEnd],
      shopmonkey: [{ date: '2026-04-10', revenue: '100.50' }],
      processor: [
        { date: '2026-04-10', revenue: 40 },
        { date: '2026-04-08', revenue: 25 },
      ],
      manual: [
        { sale_date: '2026-04-10', total: 80, net_deposit: 500 },
        { sale_date: '2026-04-07', total: '14.75', net_deposit: 40 },
      ],
      wrong: currentWeek,
    });

    const result = await run(store.db, weekEnd);

    assert.equal(result.prevWeekStart, prevStart);
    assert.equal(result.prevWeekEnd, prevEnd);
    assertWindow(store.calls, prevStart, prevEnd);
    assertManualTenders(store.calls);
    assert.equal(result.prevRevenue, 140.25);
  });

  it('keeps the prior Monday–Friday across daylight-saving changes', async () => {
    const spring = revenueDb({
      window: ['2026-03-02', '2026-03-06'],
      shopmonkey: [{ date: '2026-03-06', revenue: 61 }],
      wrong: { shopmonkey: [{ date: '2026-03-13', revenue: 9999 }] },
    });
    const springResult = await run(spring.db, '2026-03-13');
    assert.equal(springResult.prevWeekStart, '2026-03-02');
    assert.equal(springResult.prevWeekEnd, '2026-03-06');
    assertWindow(spring.calls, '2026-03-02', '2026-03-06');
    assert.equal(springResult.prevRevenue, 61);

    const fall = revenueDb({
      window: ['2026-10-26', '2026-10-30'],
      processor: [{ date: '2026-10-30', revenue: 62 }],
      wrong: { processor: [{ date: '2026-11-06', revenue: 9999 }] },
    });
    const fallResult = await run(fall.db, '2026-11-06');
    assert.equal(fallResult.prevWeekStart, '2026-10-26');
    assert.equal(fallResult.prevWeekEnd, '2026-10-30');
    assertWindow(fall.calls, '2026-10-26', '2026-10-30');
    assert.equal(fallResult.prevRevenue, 62);
  });

  it('treats a stored zero as present so a later source is not added for that day', async () => {
    const shopmonkeyZero = revenueDb({
      window: [prevStart, prevEnd],
      shopmonkey: [{ date: '2026-04-10', revenue: 0 }],
      processor: [{ date: '2026-04-10', revenue: 500 }],
      manual: [{ sale_date: '2026-04-10', total: 80 }],
    });
    const fromShopmonkey = await run(shopmonkeyZero.db, weekEnd);
    assert.equal(fromShopmonkey.prevRevenue, 0);

    const processorZero = revenueDb({
      window: [prevStart, prevEnd],
      processor: [{ date: '2026-04-08', revenue: 0 }],
      manual: [{ sale_date: '2026-04-08', total: 80 }],
    });
    const fromProcessor = await run(processorZero.db, weekEnd);
    assert.equal(fromProcessor.prevRevenue, 0);
  });

  it('falls through when ShopMonkey or the processor query fails, and still fails if manual sales fail', async () => {
    const shopmonkeyDown = revenueDb({
      window: [prevStart, prevEnd],
      shopmonkey: new Error('shopmonkey unavailable'),
      processor: [{ date: '2026-04-08', revenue: 40 }],
      manual: [{ sale_date: '2026-04-08', total: 10 }],
    });
    const fromProcessor = await run(shopmonkeyDown.db, weekEnd);
    assert.equal(fromProcessor.prevRevenue, 40);

    const processorDown = revenueDb({
      window: [prevStart, prevEnd],
      processor: new Error('processor unavailable'),
      manual: [{ sale_date: '2026-04-08', total: 9.75 }],
    });
    const fromManual = await run(processorDown.db, weekEnd);
    assert.equal(fromManual.prevRevenue, 9.75);

    const manualDown = revenueDb({
      window: [prevStart, prevEnd],
      shopmonkey: [{ date: '2026-04-08', revenue: 100 }],
      manual: new Error('sales summary unavailable'),
    });
    await assert.rejects(
      () => run(manualDown.db, weekEnd),
      /sales summary unavailable/
    );
  });

  it('returns no previous-week revenue when every source is empty', async () => {
    const store = revenueDb({ window: [prevStart, prevEnd] });
    const result = await run(store.db, weekEnd);
    assert.equal(result.prevRevenue, 0);
    assert.equal(result.prevWeekStart, prevStart);
    assert.equal(result.prevWeekEnd, prevEnd);
    assertWindow(store.calls, prevStart, prevEnd);
    assertManualTenders(store.calls);
  });
});
