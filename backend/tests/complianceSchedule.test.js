import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  calculateDueDate,
  getPeriodLabel,
  getPeriodsToGenerate,
  openInstanceScheduleUpdate,
  scheduleForInstance,
} from '../utils/complianceSchedule.js';

const salesTax = {
  frequency: 'monthly',
  due_day: 20,
  due_rule_json: JSON.stringify({ offset_months: 1, day_of_month: 20 }),
};

const payrollDeposit = {
  frequency: 'monthly',
  due_day: 15,
  due_rule_json: JSON.stringify({ offset_months: 1, day_of_month: 15 }),
};

const form941 = {
  frequency: 'quarterly',
  due_rule_json: JSON.stringify({
    quarters: {
      Q1: { period_end: '03-31', due: '04-30' },
      Q2: { period_end: '06-30', due: '07-31' },
      Q3: { period_end: '09-30', due: '10-31' },
      Q4: { period_end: '12-31', due: '01-31' },
    },
  }),
};

const form940 = {
  frequency: 'annual',
  due_day: 31,
  due_rule_json: JSON.stringify({ due_month: 1, due_day: 31 }),
};

const monthlyDue = {
  '2026-01-31': ['2026-02-20', '2026-02-15'],
  '2026-02-28': ['2026-03-20', '2026-03-15'],
  '2026-03-31': ['2026-04-20', '2026-04-15'],
  '2026-04-30': ['2026-05-20', '2026-05-15'],
  '2026-05-31': ['2026-06-20', '2026-06-15'],
  '2026-06-30': ['2026-07-20', '2026-07-15'],
  '2026-07-31': ['2026-08-20', '2026-08-15'],
  '2026-08-31': ['2026-09-20', '2026-09-15'],
  '2026-09-30': ['2026-10-20', '2026-10-15'],
  '2026-10-31': ['2026-11-20', '2026-11-15'],
  '2026-11-30': ['2026-12-20', '2026-12-15'],
  '2026-12-31': ['2027-01-20', '2027-01-15'],
};

describe('compliance due dates', () => {
  it('keeps monthly sales tax and payroll deposits on the following month', () => {
    for (const [periodEnd, [salesDue, payrollDue]] of Object.entries(monthlyDue)) {
      assert.equal(calculateDueDate(salesTax, null, periodEnd), salesDue, periodEnd);
      assert.equal(calculateDueDate(payrollDeposit, null, periodEnd), payrollDue, periodEnd);
    }
  });

  it('does not turn a 31-day period into the month after next', () => {
    assert.equal(calculateDueDate(salesTax, null, '2026-03-31'), '2026-04-20');
    assert.equal(calculateDueDate(salesTax, null, '2026-08-31'), '2026-09-20');
    assert.equal(calculateDueDate(salesTax, null, '2026-10-31'), '2026-11-20');
    assert.equal(calculateDueDate(payrollDeposit, null, '2027-01-31'), '2027-02-15');
  });

  it('uses the quarter rule, including Q4 in the next year', () => {
    assert.equal(calculateDueDate(form941, null, '2026-03-31'), '2026-04-30');
    assert.equal(calculateDueDate(form941, null, '2026-06-30'), '2026-07-31');
    assert.equal(calculateDueDate(form941, null, '2026-09-30'), '2026-10-31');
    assert.equal(calculateDueDate(form941, null, '2026-12-31'), '2027-01-31');
  });

  it('falls back to the last day of the month after the quarter', () => {
    const quarterly = { frequency: 'quarterly', due_rule_json: '{}' };
    assert.equal(calculateDueDate(quarterly, null, '2026-03-31'), '2026-04-30');
    assert.equal(calculateDueDate(quarterly, null, '2026-06-30'), '2026-07-31');
    assert.equal(calculateDueDate(quarterly, null, '2026-09-30'), '2026-10-31');
    assert.equal(calculateDueDate(quarterly, null, '2026-12-31'), '2027-01-31');
  });

  it('schedules annual Form 940 on January 31 of the next year', () => {
    assert.equal(calculateDueDate(form940, null, '2026-12-31'), '2027-01-31');
  });

  it('clamps a 31st due day onto the last real day of a short month', () => {
    const due31 = {
      frequency: 'monthly',
      due_rule_json: JSON.stringify({ offset_months: 1, day_of_month: 31 }),
    };
    assert.equal(calculateDueDate(due31, null, '2026-01-31'), '2026-02-28');
    assert.equal(calculateDueDate(due31, null, '2024-01-31'), '2024-02-29');
  });

  it('adds 30 calendar days for an obligation without a frequency rule', () => {
    const custom = { frequency: 'custom', due_rule_json: '{}' };
    assert.equal(calculateDueDate(custom, null, '2026-03-31'), '2026-04-30');
    assert.equal(calculateDueDate(custom, null, '2026-01-31'), '2026-03-02');
  });
});

describe('compliance period labels and windows', () => {
  it('names the reporting month from the calendar date', () => {
    assert.equal(getPeriodLabel(salesTax, '2026-12-01', '2026-12-31'), 'December 2026');
    assert.equal(getPeriodLabel(salesTax, '2026-04-01', '2026-04-30'), 'April 2026');
    assert.equal(getPeriodLabel(form941, '2026-01-01', '2026-03-31'), 'Q1 2026');
    assert.equal(getPeriodLabel(form941, '2026-10-01', '2026-12-31'), 'Q4 2026');
    assert.equal(getPeriodLabel(form940, '2026-01-01', '2026-12-31'), '2026');
  });

  it('keeps December 1 in December, with November behind and January ahead', () => {
    const periods = getPeriodsToGenerate(salesTax, '2026-12-01');
    assert.deepEqual(periods, [
      { start: '2026-12-01', end: '2026-12-31' },
      { start: '2026-11-01', end: '2026-11-30' },
      { start: '2027-01-01', end: '2027-01-31' },
    ]);
  });

  it('uses the previous quarter when the year turns', () => {
    const periods = getPeriodsToGenerate(form941, '2026-01-15');
    assert.deepEqual(periods, [
      { start: '2026-01-01', end: '2026-03-31' },
      { start: '2025-10-01', end: '2025-12-31' },
    ]);
  });

  it('builds the January sales-tax instance with a February due date', () => {
    const periods = getPeriodsToGenerate(salesTax, '2026-12-12');
    const january = periods[2];
    const planned = scheduleForInstance(salesTax, january.start, january.end);
    assert.equal(january.end, '2027-01-31');
    assert.equal(planned.dueDate, '2027-02-20');
    assert.equal(planned.periodLabel, 'January 2027');
  });
});

describe('open instance schedule repair', () => {
  it('rewrites a shifted due date and asks for a fresh alert', () => {
    const planned = scheduleForInstance(salesTax, '2026-03-01', '2026-03-31');
    const update = openInstanceScheduleUpdate(
      {
        status: 'pending',
        due_date: '2026-05-20',
        period_label: 'March 2026',
      },
      planned
    );
    assert.equal(planned.dueDate, '2026-04-20');
    assert.deepEqual(update, {
      dueDate: '2026-04-20',
      periodLabel: 'March 2026',
      resetNotifications: true,
    });
  });

  it('renames a mislabeled month without clearing an alert that already matches the due date', () => {
    const planned = scheduleForInstance(salesTax, '2026-12-01', '2026-12-31');
    const update = openInstanceScheduleUpdate(
      {
        status: 'due_soon',
        due_date: '2027-01-20',
        period_label: 'November 2026',
      },
      planned
    );
    assert.deepEqual(update, {
      dueDate: '2027-01-20',
      periodLabel: 'December 2026',
      resetNotifications: false,
    });
  });

  it('leaves a paid filing and an already-correct row unchanged', () => {
    const planned = scheduleForInstance(salesTax, '2026-04-01', '2026-04-30');
    assert.equal(
      openInstanceScheduleUpdate(
        { status: 'paid', due_date: '2026-06-20', period_label: 'April 2026' },
        planned
      ),
      null
    );
    assert.equal(
      openInstanceScheduleUpdate(
        { status: 'pending', due_date: '2026-05-20', period_label: 'April 2026' },
        planned
      ),
      null
    );
  });
});
