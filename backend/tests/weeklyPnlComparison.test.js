import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

/**
 * Load the weekly P&L comparison math without importing compliance.js.
 * That module opens SQLite. The route's operating net ignores bank
 * expenses; the headline net subtracts them; the percent uses the
 * operating net. A zero prior net must not divide, and a loss that
 * improves must stay a positive percent.
 * Previous-week revenue selection is covered separately and is not sliced.
 */
function loadWeeklyComparison() {
  const src = fs.readFileSync(path.join(here, '../routes/compliance.js'), 'utf8');
  const netLine = statementStarting(src, 'const netProfitLoss =');
  const prevLine = statementStarting(src, 'const prevNet =');
  const comparisonLine = statementStarting(src, 'const comparison =');
  const summaryLine = lineContainingAll(src, ['net_profit_loss:', 'totalRevenue - totalPayroll - totalExpenses']);
  const comparisonFields = sliceBetween(src, 'previous_week_net:', 'change_percentage:');

  const body = [
    netLine,
    prevLine,
    comparisonLine,
    'const summary = {',
    summaryLine,
    '};',
    'const comparisonOut = {',
    comparisonFields,
    '};',
    'return { netProfitLoss, summaryNet: summary.net_profit_loss, previous_week_net: comparisonOut.previous_week_net, change_amount: comparisonOut.change_amount, change_percentage: comparisonOut.change_percentage };',
  ].join('\n');

  for (const forbidden of [
    'calculateWeeklyPayroll',
    'calculateWeeklyExpenses',
    'prevRevenue +=',
    'shopmonkey_daily_revenue',
    'processor_daily_revenue',
    'sales_daily_summary',
    'getMissingDays',
    'getCachedPnlWeekly',
    'setCachedPnlWeekly',
    'dailySales',
    'bank_transactions',
    'addDaysInHouston',
    'profit_margin',
    'profitMargin',
  ]) {
    if (body.includes(forbidden)) {
      throw new Error(`comparison slice pulled in ${forbidden}`);
    }
  }
  if (!comparisonFields.includes('previous_week_net') || !comparisonFields.includes('change_amount') || !comparisonFields.includes('change_percentage')) {
    throw new Error('slice missed the comparison fields');
  }

  return new Function(
    'totalRevenue',
    'totalPayroll',
    'totalExpenses',
    'bankExpenseTotal',
    'prevRevenue',
    'prevPayroll',
    'prevExpenses',
    'return (() => {\n' + body + '\n})();'
  );
}

function statementStarting(src, needle) {
  const at = src.indexOf(needle);
  if (at < 0) throw new Error(`missing ${needle}`);
  if (src.indexOf(needle, at + needle.length) >= 0) {
    throw new Error(`${needle} is not unique`);
  }
  const end = src.indexOf(';', at);
  if (end < 0) throw new Error(`${needle} has no semicolon`);
  return src.slice(at, end + 1);
}

function lineContainingAll(src, needles) {
  const lines = src.split('\n');
  const matches = lines.filter((line) => needles.every((needle) => line.includes(needle)));
  if (matches.length !== 1) {
    throw new Error(`expected one headline net line, found ${matches.length}`);
  }
  return matches[0];
}

function sliceBetween(src, startNeedle, endNeedle) {
  const start = src.indexOf(startNeedle);
  if (start < 0) throw new Error(`missing ${startNeedle}`);
  if (src.indexOf(startNeedle, start + startNeedle.length) >= 0) {
    throw new Error(`${startNeedle} is not unique`);
  }
  const end = src.indexOf(endNeedle, start);
  if (end < 0) throw new Error(`missing ${endNeedle}`);
  const lineEnd = src.indexOf('\n', end);
  const slice = src.slice(start, lineEnd === -1 ? src.length : lineEnd);
  if (slice.includes('profit_margin') || slice.includes('bank_expenses')) {
    throw new Error('comparison fields pulled in neighboring summary lines');
  }
  return slice;
}

const compareWeeks = loadWeeklyComparison();

function run({
  totalRevenue,
  totalPayroll,
  totalExpenses,
  bankExpenseTotal,
  prevRevenue,
  prevPayroll,
  prevExpenses,
}) {
  return compareWeeks(
    totalRevenue,
    totalPayroll,
    totalExpenses,
    bankExpenseTotal,
    prevRevenue,
    { totalPayroll: prevPayroll },
    { totalExpenses: prevExpenses }
  );
}

describe('weekly P&L week-over-week comparison', () => {
  it('does not divide when the previous operating net is zero, and still reports the dollar change', () => {
    const result = run({
      totalRevenue: 400,
      totalPayroll: 100,
      totalExpenses: 50,
      bankExpenseTotal: 25,
      prevRevenue: 80,
      prevPayroll: 50,
      prevExpenses: 30,
    });

    assert.equal(result.netProfitLoss, 250);
    assert.equal(result.summaryNet, 225);
    assert.equal(result.previous_week_net, 0);
    assert.equal(result.change_amount, 250);
    assert.equal(result.change_percentage, 0);
  });

  it('keeps a recovery from a prior loss positive by using the absolute prior net', () => {
    const result = run({
      totalRevenue: 500,
      totalPayroll: 200,
      totalExpenses: 200,
      bankExpenseTotal: 80,
      prevRevenue: 100,
      prevPayroll: 250,
      prevExpenses: 50,
    });

    assert.equal(result.netProfitLoss, 100);
    assert.equal(result.summaryNet, 20);
    assert.equal(result.previous_week_net, -200);
    assert.equal(result.change_amount, 300);
    assert.equal(result.change_percentage, 150);
  });

  it('keeps a deeper loss negative, and the percent follows the operating net rather than the bank-adjusted headline', () => {
    const result = run({
      totalRevenue: 200,
      totalPayroll: 300,
      totalExpenses: 150,
      bankExpenseTotal: 40,
      prevRevenue: 100,
      prevPayroll: 150,
      prevExpenses: 50,
    });

    assert.equal(result.netProfitLoss, -250);
    assert.equal(result.summaryNet, -290);
    assert.equal(result.previous_week_net, -100);
    assert.equal(result.change_amount, -150);
    assert.equal(result.change_percentage, -150);
  });
});
