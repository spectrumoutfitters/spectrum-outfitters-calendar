import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

/**
 * Load calculateWeeklyExpenses without importing the compliance route.
 * That module opens SQLite on import. The database is stubbed.
 */
function loadCalculateWeeklyExpenses() {
  const src = fs.readFileSync(path.join(here, '../routes/compliance.js'), 'utf8');
  const signature = 'async function calculateWeeklyExpenses(weekStart, weekEnd, weekEndingDate)';
  const start = src.indexOf(signature);
  if (start < 0) throw new Error(`missing ${signature}`);
  const body = src.slice(start, endOfBrace(src, src.indexOf('{', start)));

  if (!body.includes('prorated_amount') || !body.includes('/ 4.33')) {
    throw new Error('slice missed monthly proration');
  }
  if (!body.includes('weekEnd.substring(0, 7)')) {
    throw new Error('slice missed the week-ending month key');
  }
  if (!body.includes("frequency = 'one_time'") || !body.includes("frequency = 'weekly'") || !body.includes("frequency = 'monthly'")) {
    throw new Error('slice missed an expense frequency query');
  }
  if (body.includes('calculateWeeklyPayroll') || body.includes('getCachedPnlWeekly') || body.includes('router.')) {
    throw new Error('slice pulled in payroll, the P&L cache, or the route');
  }

  return new Function('db', `${body}\nreturn calculateWeeklyExpenses;`);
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

const calculateWeeklyExpenses = loadCalculateWeeklyExpenses();

function expenseDb(rows) {
  const calls = [];
  const db = {
    calls,
    async allAsync(sql, params) {
      calls.push({ sql, params });
      if (sql.includes("frequency = 'one_time'")) return rows.oneTime;
      if (sql.includes("frequency = 'weekly'")) return rows.weekly;
      if (sql.includes("frequency = 'monthly'")) return rows.monthly;
      throw new Error(`unexpected expense query: ${sql}`);
    },
  };
  return db;
}

function callFor(db, frequency) {
  const call = db.calls.find((c) => c.sql.includes(`frequency = '${frequency}'`));
  assert.ok(call, `missing ${frequency} query`);
  return call;
}

describe('calculateWeeklyExpenses', () => {
  it('prorates monthly bills into the week-ending month and leaves one-time and weekly amounts whole', async () => {
    const weekStart = '2026-02-28';
    const friday = '2026-03-06';
    const db = expenseDb({
      oneTime: [
        { id: 1, category: 'Parts', expense_name: 'Filters', amount: '40.50' },
        { id: 2, category: 'Parts', expense_name: 'Oil', amount: 10 },
      ],
      weekly: [
        { id: 3, category: 'Parts', expense_name: 'Shop towels', amount: '15' },
      ],
      monthly: [
        { id: 4, category: 'Insurance', expense_name: 'Garage policy', amount: '433' },
        { id: 5, category: 'Rent', expense_name: 'Bay rent', amount: 866 },
      ],
    });

    const { expenses, byCategory, totalExpenses } = await calculateWeeklyExpenses(db)(
      weekStart,
      friday,
      friday,
    );

    assert.deepEqual(callFor(db, 'one_time').params, [weekStart, friday]);
    assert.match(callFor(db, 'one_time').sql, /expense_date/);
    assert.deepEqual(callFor(db, 'weekly').params, [friday]);
    assert.match(callFor(db, 'weekly').sql, /week_ending_date/);
    assert.deepEqual(callFor(db, 'monthly').params, ['2026-03']);
    assert.match(callFor(db, 'monthly').sql, /month_year/);

    const filters = expenses.find((e) => e.id === 1);
    const towels = expenses.find((e) => e.id === 3);
    const insurance = expenses.find((e) => e.id === 4);
    const rent = expenses.find((e) => e.id === 5);

    assert.equal(filters.amount, 40.5);
    assert.equal(filters.expense_name, 'Filters');
    assert.equal(Object.hasOwn(filters, 'prorated_amount'), false);
    assert.equal(towels.amount, 15);
    assert.equal(Object.hasOwn(towels, 'prorated_amount'), false);

    assert.equal(insurance.amount, 433);
    assert.equal(insurance.prorated_amount, 433 / 4.33);
    assert.equal(insurance.expense_name, 'Garage policy');
    assert.equal(rent.amount, 866);
    assert.equal(rent.prorated_amount, 866 / 4.33);

    assert.deepEqual(byCategory.Parts.map((e) => e.id), [1, 2, 3]);
    assert.deepEqual(byCategory.Insurance.map((e) => e.id), [4]);
    assert.deepEqual(byCategory.Rent.map((e) => e.id), [5]);
    assert.equal(
      totalExpenses,
      40.5 + 10 + 15 + 433 / 4.33 + 866 / 4.33,
    );
  });

  it('returns an empty report when the week has no expenses', async () => {
    const db = expenseDb({ oneTime: [], weekly: [], monthly: [] });
    const report = await calculateWeeklyExpenses(db)('2026-03-01', '2026-03-07', '2026-03-07');

    assert.equal(db.calls.length, 3);
    assert.deepEqual(callFor(db, 'monthly').params, ['2026-03']);
    assert.deepEqual(report.expenses, []);
    assert.deepEqual(report.byCategory, {});
    assert.equal(report.totalExpenses, 0);
  });
});
