import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcal-cleanup-'));
const dbPath = path.join(tmpDir, 'schedule.db');
process.env.DATABASE_PATH = dbPath;

const {
  googleCalendarPullFailed,
  removeStaleGoogleSourcedScheduleEntries,
} = await import('../utils/googleCalendarService.js');
const { default: db } = await import('../database/db.js');

async function resetScheduleTable() {
  await db.runAsync('DROP TABLE IF EXISTS schedule_entries');
  await db.runAsync(`
    CREATE TABLE schedule_entries (
      id INTEGER PRIMARY KEY,
      user_id INTEGER,
      start_date TEXT,
      end_date TEXT,
      type TEXT,
      status TEXT,
      source TEXT,
      google_event_id TEXT,
      last_synced_at TEXT
    )
  `);
}

describe('googleCalendarPullFailed', () => {
  it('treats a missing or disconnected pull as failure', () => {
    assert.equal(googleCalendarPullFailed(null), true);
    assert.equal(googleCalendarPullFailed({ ran: false, reason: 'not_connected' }), true);
  });

  it('treats per-calendar Google errors as failure', () => {
    assert.equal(
      googleCalendarPullFailed({
        ran: true,
        processed: 0,
        errors: [{ calendarId: 'primary', message: 'invalid_grant' }],
      }),
      true
    );
  });

  it('accepts a completed pull with no calendar errors', () => {
    assert.equal(googleCalendarPullFailed({ ran: true, processed: 4 }), false);
    assert.equal(googleCalendarPullFailed({ ran: true, processed: 0, errors: [] }), false);
  });
});

describe('removeStaleGoogleSourcedScheduleEntries', () => {
  before(async () => {
    await resetScheduleTable();
  });

  after(async () => {
    await new Promise((resolve) => db.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('keeps refreshed Google rows and unsynced app requests, and drops stale Google copies', async () => {
    await resetScheduleTable();
    const syncStartedAt = '2026-12-25T11:00:00.000Z';
    await db.runAsync(
      `INSERT INTO schedule_entries
        (id, user_id, start_date, end_date, type, status, source, google_event_id, last_synced_at)
       VALUES
        (1, 7, '2026-12-28', '2026-12-30', 'vacation', 'approved', 'app', 'evt-app-vacation', '2026-12-25T11:00:01.000Z'),
        (2, 8, '2026-12-26', '2026-12-26', 'sick_leave', 'scheduled', 'google', 'evt-google-sick', '2026-12-25T11:00:02.000Z'),
        (3, 9, '2026-12-29', '2026-12-29', 'time_off_request', 'pending', 'app', NULL, NULL),
        (4, 10, '2026-12-27', '2026-12-27', 'other', 'scheduled', 'google', 'evt-unselected-cal', '2026-12-20T12:00:00.000Z'),
        (5, 11, '2026-12-31', '2026-12-31', 'meeting', 'scheduled', 'google', 'evt-never-synced', NULL)`
    );

    const deleted = await removeStaleGoogleSourcedScheduleEntries(syncStartedAt);
    const rows = await db.allAsync(
      'SELECT id, type, status, source, google_event_id FROM schedule_entries ORDER BY id'
    );

    assert.equal(deleted, 2);
    assert.deepEqual(
      rows.map((row) => row.id),
      [1, 2, 3]
    );
    assert.equal(rows[0].status, 'approved');
    assert.equal(rows[0].google_event_id, 'evt-app-vacation');
    assert.equal(rows[2].type, 'time_off_request');
  });

  it('does not delete anything when every Google-linked row was refreshed', async () => {
    await resetScheduleTable();
    await db.runAsync(
      `INSERT INTO schedule_entries
        (id, user_id, start_date, end_date, type, status, source, google_event_id, last_synced_at)
       VALUES
        (1, 7, '2026-12-28', '2026-12-30', 'vacation', 'approved', 'app', 'evt-app-vacation', '2026-12-25T12:00:00.000Z')`
    );

    const deleted = await removeStaleGoogleSourcedScheduleEntries('2026-12-25T11:00:00.000Z');
    const row = await db.getAsync('SELECT id, status FROM schedule_entries WHERE id = 1');

    assert.equal(deleted, 0);
    assert.equal(row.status, 'approved');
  });
});

describe('clear-and-resync route order', () => {
  it('pulls from Google before deleting any schedule rows', () => {
    const routePath = path.join(path.dirname(fileURLToPath(import.meta.url)), '../routes/googleCalendar.js');
    const src = fs.readFileSync(routePath, 'utf8');
    const start = src.indexOf("router.post('/clear-and-resync'");
    assert.ok(start >= 0, 'clear-and-resync route missing');
    const body = src.slice(start, src.indexOf('export default router'));
    const pullAt = body.indexOf('pullChangesFromGoogle');
    const deleteAt = body.indexOf('removeStaleGoogleSourcedScheduleEntries');
    const wipeAt = body.indexOf('clearGoogleSourcedScheduleEntries');
    assert.ok(pullAt >= 0, 'cleanup must pull from Google');
    assert.ok(deleteAt > pullAt, 'stale-row delete must run after the pull');
    assert.equal(wipeAt, -1, 'cleanup must not wipe every Google-linked row before the pull');
    assert.ok(body.includes('googleCalendarPullFailed'), 'failed pulls must skip the delete');
  });
});
