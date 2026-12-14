import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const TODAY = '2026-04-20';
const WEEK = '2026-04-17';
const NEXT_WEEK = '2026-04-24';

/**
 * Load the split-pay recorders without importing payrollSplitRuns.js.
 * That module opens SQLite. Callers pass today and weekEnding, so the
 * Houston date helpers must not run. Each fixture sets weekly_salary and
 * split_reimbursable_amount to the same number, so these tests do not
 * choose which field wins.
 */
function loadSplitPayRuns(db) {
  const src = fs.readFileSync(path.join(here, '../utils/payrollSplitRuns.js'), 'utf8');
  const marker = 'function toNumber(v) {';
  const start = src.indexOf(marker);
  if (start < 0) throw new Error(`missing ${marker}`);
  const body = src.slice(start);
  if (body.includes('import ') || body.includes('database/db.js')) {
    throw new Error('slice included the database import');
  }
  assertInsertIgnoresDuplicateWeek(src);
  assertReadKeepsEveryWeek(src);

  const code = body.replace(/^export /gm, '');
  return new Function(
    'db',
    'getTodayInHouston',
    'addDaysInHouston',
    'getHoustonDayOfWeek',
    `${code}\nreturn { recordWeeklySplitPayRuns, getSplitPayRunsBySource };\n`
  )(db, timezoneNotUsed, timezoneNotUsed, timezoneNotUsed);
}

function timezoneNotUsed() {
  throw new Error('split pay run test passed today and weekEnding');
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
      if (quote === '`' && ch === '$' && src[i + 1] === '{') {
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

function functionBody(src, signature) {
  const at = src.indexOf(signature);
  if (at < 0) throw new Error(`missing ${signature}`);
  return src.slice(at, endOfBrace(src, at + signature.length - 1));
}

function compact(sql) {
  return String(sql).replace(/\s+/g, ' ').trim();
}

function assertInsertIgnoresDuplicateWeek(src) {
  const fn = functionBody(src, 'export async function recordWeeklySplitPayRuns(opts = {}) {');
  if (!/INSERT\s+OR\s+IGNORE\s+INTO\s+payroll_split_pay_runs/i.test(compact(fn))) {
    throw new Error('recordWeeklySplitPayRuns must INSERT OR IGNORE into payroll_split_pay_runs');
  }
  if (!fn.includes('week_ending_date')) {
    throw new Error('split pay run insert dropped week_ending_date');
  }
}

function assertReadKeepsEveryWeek(src) {
  const fn = functionBody(src, 'export async function getSplitPayRunsBySource() {');
  const text = compact(fn);
  if (!/FROM\s+payroll_split_pay_runs\b/i.test(text)) {
    throw new Error('getSplitPayRunsBySource must read payroll_split_pay_runs');
  }
  if (/\bWHERE\b/i.test(text)) {
    throw new Error('getSplitPayRunsBySource must return every stored week');
  }
  for (const name of ['source_type', 'source_id', 'week_ending_date', 'pay_date']) {
    if (!fn.includes(name)) throw new Error(`getSplitPayRunsBySource dropped ${name}`);
  }
}

function splitCsv(inner) {
  return inner.split(',').map((part) => part.trim().toLowerCase());
}

function insertBinding(sql, params) {
  const text = compact(sql);
  const matched = text.match(
    /INSERT\s+(?:OR\s+\w+\s+)?INTO\s+payroll_split_pay_runs\s*\(([^)]*)\)\s*VALUES\s*\(([^)]*)\)/i
  );
  assert.ok(matched, 'split pay run insert must name payroll_split_pay_runs');
  const columns = splitCsv(matched[1]);
  const values = splitCsv(matched[2]);
  assert.equal(columns.length, values.length, 'insert columns and values must line up');
  const row = {};
  let paramIndex = 0;
  values.forEach((token, index) => {
    if (token === '?') {
      row[columns[index]] = params[paramIndex];
      paramIndex += 1;
    } else {
      row[columns[index]] = token.replace(/^['"]|['"]$/g, '');
    }
  });
  assert.equal(paramIndex, params?.length ?? 0, 'every bound insert value must belong to a named column');
  return row;
}

function ignoresConflict(sql) {
  return /\bINSERT\s+OR\s+IGNORE\b/i.test(compact(sql));
}

function replacesConflict(sql) {
  const text = compact(sql);
  return /\bOR\s+REPLACE\b/i.test(text) || /\bREPLACE\s+INTO\b/i.test(text);
}

function runKey(row) {
  return `${row.source_type}:${String(row.source_id)}:${row.week_ending_date}`;
}

/**
 * UNIQUE(source_type, source_id, week_ending_date) from database/startup.js.
 * INSERT OR IGNORE keeps the first amount and reports changes 0.
 */
function createRecordDb({ users = [], people = [] } = {}) {
  const rows = [];
  const db = {
    rows,
    async allAsync(sql) {
      const text = compact(sql);
      if (/FROM\s+payroll_people\b/i.test(text)) return people;
      if (/FROM\s+users\b/i.test(text)) return users;
      throw new Error(`unexpected query: ${text}`);
    },
    async runAsync(sql, params = []) {
      const row = insertBinding(sql, params);
      const key = runKey(row);
      const existing = rows.find((stored) => runKey(stored) === key);
      if (existing) {
        if (replacesConflict(sql)) {
          existing.amount = row.amount;
          existing.source_label = row.source_label;
          return { changes: 1 };
        }
        if (ignoresConflict(sql)) return { changes: 0 };
        throw new Error('SQLITE_CONSTRAINT: UNIQUE constraint failed: payroll_split_pay_runs');
      }
      rows.push({ ...row });
      return { changes: 1 };
    },
  };
  return db;
}

function createReadDb(rows) {
  return {
    async allAsync(sql) {
      const text = compact(sql);
      if (!/FROM\s+payroll_split_pay_runs\b/i.test(text)) {
        throw new Error(`unexpected query: ${text}`);
      }
      if (/\bWHERE\b/i.test(text)) {
        throw new Error('getSplitPayRunsBySource must return every stored week');
      }
      return rows.map((row) => ({ ...row }));
    },
  };
}

function record(db, weekEnding = WEEK) {
  const { recordWeeklySplitPayRuns } = loadSplitPayRuns(db);
  return recordWeeklySplitPayRuns({ today: TODAY, weekEnding });
}

function runsOf(grouped, key) {
  return (grouped[key] || [])
    .map((row) => ({ pay_date: row.pay_date, amount: row.amount }))
    .sort((a, b) => String(a.pay_date).localeCompare(String(b.pay_date)) || a.amount - b.amount);
}

describe('recordWeeklySplitPayRuns', () => {
  it('counts a new week once and keeps the first amount when that week is recorded again', async () => {
    const users = [{ id: 4, full_name: 'Sam', weekly_salary: 450, split_reimbursable_amount: 450 }];
    const db = createRecordDb({ users });
    const first = await record(db);
    assert.equal(first.inserted, 1);
    assert.equal(first.weekEnding, WEEK);
    assert.equal(db.rows.length, 1);
    assert.equal(db.rows[0].source_type, 'user');
    assert.equal(db.rows[0].source_id, 4);
    assert.equal(db.rows[0].week_ending_date, WEEK);
    assert.equal(db.rows[0].amount, 450);

    users[0] = { id: 4, full_name: 'Sam', weekly_salary: 999, split_reimbursable_amount: 999 };
    const second = await record(db);
    assert.equal(second.inserted, 0);
    assert.equal(second.weekEnding, WEEK);
    assert.equal(db.rows.length, 1);
    assert.equal(db.rows[0].amount, 450);
  });

  it('records a later week for the same source', async () => {
    const db = createRecordDb({
      users: [{ id: 4, full_name: 'Sam', weekly_salary: 450, split_reimbursable_amount: 450 }],
    });
    await record(db, WEEK);
    const next = await record(db, NEXT_WEEK);
    assert.equal(next.inserted, 1);
    assert.equal(next.weekEnding, NEXT_WEEK);
    assert.deepEqual(
      db.rows.map((row) => row.week_ending_date).sort(),
      [WEEK, NEXT_WEEK]
    );
  });

  it('stores a user and a payroll person separately, including source id 0', async () => {
    const db = createRecordDb({
      users: [{ id: 0, full_name: 'Zero', weekly_salary: 100, split_reimbursable_amount: 100 }],
      people: [{ id: 0, full_name: 'Also', weekly_salary: 80, split_reimbursable_amount: 80 }],
    });
    const result = await record(db);
    assert.equal(result.inserted, 2);
    assert.deepEqual(
      db.rows
        .map((row) => ({
          source_type: row.source_type,
          source_id: row.source_id,
          amount: row.amount,
        }))
        .sort((a, b) => String(a.source_type).localeCompare(String(b.source_type))),
      [
        { source_type: 'payroll_person', source_id: 0, amount: 80 },
        { source_type: 'user', source_id: 0, amount: 100 },
      ]
    );
  });

  it('skips a non-positive amount and still returns the requested week when nobody qualifies', async () => {
    const skipped = createRecordDb({
      users: [{ id: 1, full_name: 'Skip', weekly_salary: 0, split_reimbursable_amount: 0 }],
      people: [{ id: 2, full_name: 'Keep', weekly_salary: 450, split_reimbursable_amount: 450 }],
    });
    const mixed = await record(skipped);
    assert.equal(mixed.inserted, 1);
    assert.equal(mixed.weekEnding, WEEK);
    assert.deepEqual(
      skipped.rows.map((row) => row.source_id),
      [2]
    );

    const none = createRecordDb();
    const empty = await record(none);
    assert.equal(empty.inserted, 0);
    assert.equal(empty.weekEnding, WEEK);
    assert.equal(none.rows.length, 0);
  });
});

describe('getSplitPayRunsBySource', () => {
  it('groups weeks by the finance source key and maps week_ending_date to pay_date', async () => {
    const db = createReadDb([
      { source_type: 'user', source_id: 0, week_ending_date: WEEK, amount: 100 },
      { source_type: 'user', source_id: 4, week_ending_date: '2026-04-10', amount: 200 },
      { source_type: 'user', source_id: 4, week_ending_date: WEEK, amount: 450 },
      { source_type: 'payroll_person', source_id: 4, week_ending_date: WEEK, amount: 80 },
    ]);
    const { getSplitPayRunsBySource } = loadSplitPayRuns(db);
    const grouped = await getSplitPayRunsBySource();
    assert.deepEqual(Object.keys(grouped).sort(), ['payroll_person:4', 'user:0', 'user:4']);
    assert.deepEqual(runsOf(grouped, 'user:0'), [{ pay_date: WEEK, amount: 100 }]);
    assert.deepEqual(runsOf(grouped, 'user:4'), [
      { pay_date: '2026-04-10', amount: 200 },
      { pay_date: WEEK, amount: 450 },
    ]);
    assert.deepEqual(runsOf(grouped, 'payroll_person:4'), [{ pay_date: WEEK, amount: 80 }]);
  });

  it('returns an empty object when no runs are stored', async () => {
    const { getSplitPayRunsBySource } = loadSplitPayRuns(createReadDb([]));
    assert.deepEqual(await getSplitPayRunsBySource(), {});
  });
});
