import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  dedupePayRecordsList,
  normalizePayRecordDate,
  payRecordDedupeKey,
} from '../utils/payrollDedupe.js';

describe('normalizePayRecordDate', () => {
  it('keeps a calendar day and trims surrounding space', () => {
    assert.equal(normalizePayRecordDate('2026-04-14'), '2026-04-14');
    assert.equal(normalizePayRecordDate('  2026-04-14  '), '2026-04-14');
  });

  it('uses the YYYY-MM-DD prefix of an ISO timestamp instead of shifting it into Houston local time', () => {
    // 2026-04-01T00:30:00.000Z is 2026-03-31 19:30 in America/Chicago.
    // Monthly reimbursement owed buckets this prefix, so a timezone conversion would move the paycheck into March.
    assert.equal(normalizePayRecordDate('2026-04-14T16:28:00.000Z'), '2026-04-14');
    assert.equal(normalizePayRecordDate('  2026-04-01T00:30:00.000Z'), '2026-04-01');
    assert.equal(normalizePayRecordDate('2026-04-14T16:28:00.000Z').slice(0, 7), '2026-04');
  });

  it('reads a leading calendar day and drops trailing junk', () => {
    assert.equal(normalizePayRecordDate('2026-04-14 extra'), '2026-04-14');
  });

  it('returns an empty day for missing or unparseable values', () => {
    assert.equal(normalizePayRecordDate(''), '');
    assert.equal(normalizePayRecordDate(null), '');
    assert.equal(normalizePayRecordDate(undefined), '');
    assert.equal(normalizePayRecordDate('pending'), '');
    assert.equal(normalizePayRecordDate('   '), '');
  });
});

describe('payRecordDedupeKey', () => {
  it('treats a date-only row and the same ISO calendar day as one paycheck, including string amounts', () => {
    const dateOnly = payRecordDedupeKey({ pay_date: '2026-04-14', amount: 450 });
    const iso = payRecordDedupeKey({ pay_date: '2026-04-14T16:28:00.000Z', amount: '450.00' });
    assert.equal(dateOnly, iso);
  });

  it('keeps same-day rows apart when the cent-rounded amounts differ', () => {
    assert.notEqual(
      payRecordDedupeKey({ pay_date: '2026-04-14', amount: 1850 }),
      payRecordDedupeKey({ pay_date: '2026-04-14', amount: 450 })
    );
    assert.notEqual(
      payRecordDedupeKey({ pay_date: '2026-04-14', amount: 10.004 }),
      payRecordDedupeKey({ pay_date: '2026-04-14', amount: 10.006 })
    );
  });

  it('collapses amounts that round to the same cent and treats a non-numeric amount as zero', () => {
    assert.equal(
      payRecordDedupeKey({ pay_date: '2026-04-14', amount: 10.004 }),
      payRecordDedupeKey({ pay_date: '2026-04-14', amount: 10.001 })
    );
    assert.equal(
      payRecordDedupeKey({ pay_date: '2026-04-14', amount: 'nope' }),
      payRecordDedupeKey({ pay_date: '2026-04-14', amount: 0 })
    );
    assert.equal(
      payRecordDedupeKey({ pay_date: '2026-04-14', amount: null }),
      payRecordDedupeKey({ pay_date: '2026-04-14', amount: 0 })
    );
  });

  it('does not give a missing or unparseable date the identity of a real calendar day', () => {
    const dated = payRecordDedupeKey({ pay_date: '2026-04-14', amount: 450 });
    assert.notEqual(payRecordDedupeKey({ amount: 450 }), dated);
    assert.notEqual(payRecordDedupeKey({ pay_date: '   ', amount: 450 }), dated);
    assert.notEqual(payRecordDedupeKey({ pay_date: 'pending', amount: 450 }), dated);
    assert.notEqual(
      payRecordDedupeKey({ pay_date: 'pending', amount: 450 }),
      payRecordDedupeKey({ pay_date: 'void', amount: 450 })
    );
  });
});

describe('dedupePayRecordsList date identity', () => {
  it('collapses an ISO import and a date-only split row for the same calendar day and amount', () => {
    const merged = dedupePayRecordsList([
      { pay_date: '2026-04-14T16:28:00.000Z', amount: '450.00' },
      { pay_date: '2026-04-14', amount: 450 },
    ]);
    assert.equal(merged.length, 1);
    assert.equal(parseFloat(merged[0].amount), 450);
  });

  it('keeps a same-day bonus when the amounts differ', () => {
    const merged = dedupePayRecordsList([
      { pay_date: '2026-04-14T16:28:00.000Z', amount: 1850 },
      { pay_date: '2026-04-14', amount: 450 },
    ]);
    assert.equal(merged.length, 2);
  });

  it('collapses the same amount on dates exactly 6 days apart and keeps a 7-day gap', () => {
    const withinWindow = dedupePayRecordsList([
      { pay_date: '2026-04-01', amount: 450 },
      { pay_date: '2026-04-07', amount: 450 },
    ]);
    assert.equal(withinWindow.length, 1);

    const outsideWindow = dedupePayRecordsList([
      { pay_date: '2026-04-01', amount: 450 },
      { pay_date: '2026-04-08', amount: 450 },
    ]);
    assert.equal(outsideWindow.length, 2);
  });

  it('returns an empty list when there are no records', () => {
    assert.deepEqual(dedupePayRecordsList(null), []);
    assert.deepEqual(dedupePayRecordsList(undefined), []);
  });
});
