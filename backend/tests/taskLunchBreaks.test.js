import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import sqlite3 from 'sqlite3';
import { calculateDuration } from '../../frontend/src/utils/helpers.js';
import { fetchTaskLunchBreaks } from '../utils/taskLunchBreaks.js';

const BUGGY_LUNCH_SQL = `
  SELECT
    te.clock_out AS break_start,
    te2.clock_in AS break_end
  FROM time_entries te
  LEFT JOIN time_entries te2 ON
    te2.user_id = te.user_id
    AND te2.clock_in > te.clock_out
    AND (te2.notes IS NULL OR te2.notes NOT LIKE '%Lunch break%')
  WHERE te.user_id = ?
    AND te.notes LIKE '%Lunch break%'
    AND te.clock_out IS NOT NULL
    AND te.clock_out >= ?
    AND (te2.clock_in IS NULL OR te2.clock_in <= ?)
  ORDER BY te.clock_out ASC
`;

function openDb() {
  const db = new sqlite3.Database(':memory:');
  const allAsync = (sql, params = []) => new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
  });
  const runAsync = (sql, params = []) => new Promise((resolve, reject) => {
    db.run(sql, params, (err) => (err ? reject(err) : resolve()));
  });
  return {
    allAsync,
    runAsync,
    close: () => new Promise((resolve, reject) => {
      db.close((err) => (err ? reject(err) : resolve()));
    }),
  };
}

async function createTimeEntries(db) {
  await db.runAsync(`
    CREATE TABLE time_entries (
      id INTEGER PRIMARY KEY,
      user_id INTEGER,
      clock_in TEXT,
      clock_out TEXT,
      notes TEXT,
      break_minutes INTEGER
    )
  `);
}

async function insertEntry(db, row) {
  await db.runAsync(
    `INSERT INTO time_entries (user_id, clock_in, clock_out, notes, break_minutes)
     VALUES (?, ?, ?, ?, ?)`,
    [row.userId, row.clockIn, row.clockOut, row.notes, row.breakMinutes ?? 0],
  );
}

describe('fetchTaskLunchBreaks', () => {
  it('pairs each lunch with only the next clock-in, so a multi-day job keeps its working time', async () => {
    const db = openDb();
    try {
      await createTimeEntries(db);
      const userId = 7;
      await insertEntry(db, {
        userId,
        clockIn: '2026-04-06T14:00:00.000Z',
        clockOut: '2026-04-06T17:00:00.000Z',
        notes: 'Lunch break',
        breakMinutes: 60,
      });
      await insertEntry(db, {
        userId,
        clockIn: '2026-04-06T18:00:00.000Z',
        clockOut: '2026-04-06T22:00:00.000Z',
        notes: null,
      });
      await insertEntry(db, {
        userId,
        clockIn: '2026-04-07T13:00:00.000Z',
        clockOut: '2026-04-07T17:00:00.000Z',
        notes: 'Lunch break',
        breakMinutes: 60,
      });
      await insertEntry(db, {
        userId,
        clockIn: '2026-04-07T18:00:00.000Z',
        clockOut: '2026-04-07T22:00:00.000Z',
        notes: null,
      });
      await insertEntry(db, {
        userId,
        clockIn: '2026-04-08T13:00:00.000Z',
        clockOut: '2026-04-08T22:00:00.000Z',
        notes: null,
      });

      const startedAt = '2026-04-06T14:00:00.000Z';
      const completedAt = '2026-04-08T16:00:00.000Z';
      const taskEnd = completedAt;

      const duplicated = await db.allAsync(BUGGY_LUNCH_SQL, [userId, startedAt, taskEnd]);
      assert.ok(duplicated.length > 2, 'the old join emits one row per later clock-in');

      const lunches = await fetchTaskLunchBreaks(db, {
        userId,
        startedAt,
        completedAt,
        userName: 'Sam',
      });

      assert.deepEqual(lunches.map((row) => ({
        break_start: row.break_start,
        break_end: row.break_end,
        user_name: row.user_name,
      })), [
        {
          break_start: '2026-04-06T17:00:00.000Z',
          break_end: '2026-04-06T18:00:00.000Z',
          user_name: 'Sam',
        },
        {
          break_start: '2026-04-07T17:00:00.000Z',
          break_end: '2026-04-07T18:00:00.000Z',
          user_name: 'Sam',
        },
      ]);

      const shown = calculateDuration(startedAt, completedAt, lunches, null);
      const shownWithDuplicates = calculateDuration(startedAt, completedAt, duplicated, null);
      assert.equal(shown, '48h 0m');
      assert.equal(shownWithDuplicates, null);
    } finally {
      await db.close();
    }
  });

  it('keeps an open lunch as a single pause with no end', async () => {
    const db = openDb();
    try {
      await createTimeEntries(db);
      await insertEntry(db, {
        userId: 3,
        clockIn: '2026-04-06T14:00:00.000Z',
        clockOut: '2026-04-06T17:00:00.000Z',
        notes: 'Lunch break',
        breakMinutes: 60,
      });

      const lunches = await fetchTaskLunchBreaks(db, {
        userId: 3,
        startedAt: '2026-04-06T14:00:00.000Z',
        completedAt: null,
      });

      assert.equal(lunches.length, 1);
      assert.equal(lunches[0].break_start, '2026-04-06T17:00:00.000Z');
      assert.equal(lunches[0].break_end, null);
      assert.equal(lunches[0].reason, 'Lunch break');
    } finally {
      await db.close();
    }
  });

  it('ignores a lunch that starts after the task is completed', async () => {
    const db = openDb();
    try {
      await createTimeEntries(db);
      await insertEntry(db, {
        userId: 3,
        clockIn: '2026-04-06T18:00:00.000Z',
        clockOut: '2026-04-06T19:00:00.000Z',
        notes: 'Lunch break',
        breakMinutes: 60,
      });
      await insertEntry(db, {
        userId: 3,
        clockIn: '2026-04-06T20:00:00.000Z',
        clockOut: null,
        notes: null,
      });

      const lunches = await fetchTaskLunchBreaks(db, {
        userId: 3,
        startedAt: '2026-04-06T14:00:00.000Z',
        completedAt: '2026-04-06T16:00:00.000Z',
      });

      assert.deepEqual(lunches, []);
    } finally {
      await db.close();
    }
  });
});
