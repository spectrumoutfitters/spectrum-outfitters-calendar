import { addDaysInHouston, getTodayInHouston } from './appTimezone.js';

const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

/**
 * Calendar-day math for compliance periods.
 * Date#setMonth overflows when the next month is shorter (March 31 becomes May),
 * and toISOString shifts the day when the process timezone is not UTC.
 * These helpers stay on the YYYY-MM-DD calendar instead.
 */

function calendarParts(dateStr) {
  const match = String(dateStr || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) {
    throw new Error(`Invalid calendar date: ${dateStr}`);
  }
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  if (m < 1 || m > 12 || d < 1 || d > 31) {
    throw new Error(`Invalid calendar date: ${dateStr}`);
  }
  return { y, m, d };
}

function isoDate(y, m, d) {
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

function lastDayOfMonth(y, m) {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

function addCalendarMonths(y, m, delta) {
  const index = y * 12 + (m - 1) + delta;
  const ny = Math.floor(index / 12);
  const nm = (index % 12) + 1;
  return { y: ny, m: nm };
}

function clampDay(y, m, day) {
  const n = Number(day);
  const last = lastDayOfMonth(y, m);
  if (!Number.isFinite(n) || n < 1) return last;
  return Math.min(Math.trunc(n), last);
}

function readRules(obligation) {
  const raw = obligation?.due_rule_json;
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  return JSON.parse(raw);
}

function quarterForMonth(month) {
  if (month <= 3) return 'Q1';
  if (month <= 6) return 'Q2';
  if (month <= 9) return 'Q3';
  return 'Q4';
}

function dueFromMonthDay(year, monthDay) {
  const match = String(monthDay || '').match(/^(\d{2})-(\d{2})$/);
  if (!match) return null;
  const m = Number(match[1]);
  const d = Number(match[2]);
  if (m < 1 || m > 12) return null;
  return isoDate(year, m, clampDay(year, m, d));
}

function dayAfterMonths(periodEnd, months, dayOfMonth) {
  const end = calendarParts(periodEnd);
  const target = addCalendarMonths(end.y, end.m, months);
  return isoDate(target.y, target.m, clampDay(target.y, target.m, dayOfMonth));
}

export function calculateDueDate(obligation, _periodStart, periodEnd) {
  const rules = readRules(obligation);
  const end = calendarParts(periodEnd);

  if (obligation.frequency === 'monthly') {
    const offset = rules.offset_months || 1;
    const day = rules.day_of_month || obligation.due_day || 15;
    return dayAfterMonths(periodEnd, offset, day);
  }

  if (obligation.frequency === 'quarterly') {
    const quarter = quarterForMonth(end.m);
    const quarterRule = rules.quarters && rules.quarters[quarter];
    if (quarterRule?.due) {
      const year = quarter === 'Q4' ? end.y + 1 : end.y;
      const due = dueFromMonthDay(year, quarterRule.due);
      if (due) return due;
    }
    const target = addCalendarMonths(end.y, end.m, 1);
    return isoDate(target.y, target.m, lastDayOfMonth(target.y, target.m));
  }

  if (obligation.frequency === 'annual') {
    const dueMonth = rules.due_month || 1;
    const dueDay = rules.due_day || obligation.due_day || 31;
    const year = end.y + 1;
    return isoDate(year, dueMonth, clampDay(year, dueMonth, dueDay));
  }

  return addDaysInHouston(String(periodEnd).trim().slice(0, 10), 30);
}

export function getPeriodLabel(obligation, periodStart, periodEnd) {
  const start = calendarParts(periodStart);
  const end = calendarParts(periodEnd);

  if (obligation.frequency === 'monthly') {
    return `${MONTH_NAMES[start.m - 1]} ${start.y}`;
  }
  if (obligation.frequency === 'quarterly') {
    return `${quarterForMonth(end.m)} ${end.y}`;
  }
  if (obligation.frequency === 'annual') {
    return `${end.y}`;
  }
  return `${String(periodStart).slice(0, 10)} - ${String(periodEnd).slice(0, 10)}`;
}

function monthPeriod(y, m) {
  return {
    start: isoDate(y, m, 1),
    end: isoDate(y, m, lastDayOfMonth(y, m)),
  };
}

function quarterPeriod(year, quarterIndex) {
  const startMonth = quarterIndex * 3 + 1;
  const endMonth = startMonth + 2;
  return {
    start: isoDate(year, startMonth, 1),
    end: isoDate(year, endMonth, lastDayOfMonth(year, endMonth)),
  };
}

export function getPeriodsToGenerate(obligation, today = getTodayInHouston()) {
  const { y, m } = calendarParts(today);
  const periods = [];

  if (obligation.frequency === 'monthly') {
    const current = { y, m };
    const previous = addCalendarMonths(y, m, -1);
    const next = addCalendarMonths(y, m, 1);
    periods.push(monthPeriod(current.y, current.m));
    periods.push(monthPeriod(previous.y, previous.m));
    periods.push(monthPeriod(next.y, next.m));
  } else if (obligation.frequency === 'quarterly') {
    const currentQuarter = Math.floor((m - 1) / 3);
    periods.push(quarterPeriod(y, currentQuarter));
    if (currentQuarter === 0) {
      periods.push(quarterPeriod(y - 1, 3));
    } else {
      periods.push(quarterPeriod(y, currentQuarter - 1));
    }
  } else if (obligation.frequency === 'annual') {
    periods.push({ start: isoDate(y, 1, 1), end: isoDate(y, 12, 31) });
    periods.push({ start: isoDate(y - 1, 1, 1), end: isoDate(y - 1, 12, 31) });
  }

  return periods;
}

export function scheduleForInstance(obligation, periodStart, periodEnd) {
  return {
    dueDate: calculateDueDate(obligation, periodStart, periodEnd),
    periodLabel: getPeriodLabel(obligation, periodStart, periodEnd),
  };
}

function calendarDay(value) {
  const match = String(value || '').trim().match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : String(value || '');
}

/**
 * What to write back onto an open instance.
 * Paid and filed rows are left alone. A due-date correction clears the
 * one-time alert flags so the real deadline can notify again.
 */
export function openInstanceScheduleUpdate(row, planned) {
  if (!row || row.status === 'paid' || row.status === 'filed') return null;
  const dueDate = calendarDay(row.due_date);
  const label = row.period_label || '';
  if (dueDate === planned.dueDate && label === planned.periodLabel) return null;
  return {
    dueDate: planned.dueDate,
    periodLabel: planned.periodLabel,
    resetNotifications: dueDate !== planned.dueDate,
  };
}
