import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

/**
 * Load persistBookingSettings without importing utils/customerBookingService.js.
 * That module opens SQLite at import time through database/db.js.
 */
function persistBookingSettingsLoader(db) {
  const src = fs.readFileSync(path.join(here, '../utils/customerBookingService.js'), 'utf8');

  const defaults = sliceConstObject(src, 'const SETTINGS_DEFAULTS = {');
  const helpers = [
    sliceFunction(src, 'function uniqStrings(list) {'),
    sliceFunction(src, 'function uniqCalendarIds(ids) {'),
    sliceFunction(src, 'function parseJsonSafe(raw, fallback) {'),
    sliceFunction(src, 'function sanitizeWeeklyHoursJson(rawStr) {'),
    sliceFunction(src, 'function sanitizeServiceChecklist(parsed) {').replace(/^export /m, ''),
    sliceFunction(src, 'function emailListFromJson(raw) {')
  ];
  const persist = sliceFunction(src, 'export async function persistBookingSettings(patch) {').replace(
    /^export /m,
    ''
  );

  if (!persist.includes('INSERT INTO app_settings') || !persist.includes('async function persistBookingSettings')) {
    throw new Error('slice missed the booking settings persist writes');
  }
  if (
    persist.includes('submitCustomerBooking') ||
    persist.includes('getResolvedBookingConfig') ||
    persist.includes('googleCalendarService') ||
    persist.includes('generateCandidateSlotsUtc')
  ) {
    throw new Error('slice pulled in neighboring booking helpers');
  }

  return new Function(
    'db',
    `${defaults}\n${helpers.join('\n')}\n${persist}\nreturn persistBookingSettings;\n`
  )(db);
}

function sliceConstObject(src, sig) {
  const start = src.indexOf(sig);
  if (start < 0) throw new Error(`missing ${sig}`);
  return src.slice(start, endOfBrace(src, start + sig.length - 1));
}

function sliceFunction(src, sig) {
  const start = src.indexOf(sig);
  if (start < 0) throw new Error(`missing ${sig}`);
  return src.slice(start, endOfBrace(src, start + sig.length - 1));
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
    if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end === -1 ? src.length : end + 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '/' && isRegexStart(src, i)) {
      i = skipRegex(src, i);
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

function isRegexStart(src, index) {
  let i = index - 1;
  while (i >= 0 && (src[i] === ' ' || src[i] === '\t' || src[i] === '\n' || src[i] === '\r')) i -= 1;
  if (i < 0) return true;
  const prev = src[i];
  if ('(,=:[!&|?{};~^%*+-<>'.includes(prev)) return true;
  const before = src.slice(Math.max(0, i - 6), i + 1);
  return /\breturn$/.test(before) || /\bcase$/.test(before);
}

function skipRegex(src, start) {
  let i = start + 1;
  let inClass = false;
  for (; i < src.length; i++) {
    const ch = src[i];
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '[') inClass = true;
    else if (ch === ']') inClass = false;
    else if (ch === '/' && !inClass) return i;
  }
  throw new Error('unterminated regex');
}

function normalizeSql(sql) {
  return String(sql).replace(/\s+/g, ' ').trim();
}

function createHarness(initial = {}) {
  const store = new Map(Object.entries(initial));
  const writes = [];

  const db = {
    async runAsync(sql, params = []) {
      const normalized = normalizeSql(sql);
      writes.push({ sql: normalized, params: [...params] });

      if (!/INSERT INTO app_settings/i.test(normalized)) {
        throw new Error(`unexpected persist SQL: ${normalized}`);
      }
      if (!/ON CONFLICT/i.test(normalized) || !/CURRENT_TIMESTAMP/i.test(normalized)) {
        throw new Error(`persist SQL lost upsert or CURRENT_TIMESTAMP: ${normalized}`);
      }
      if (!/\bkey\b/i.test(normalized) || !/\bvalue\b/i.test(normalized)) {
        throw new Error(`persist SQL lost key/value columns: ${normalized}`);
      }

      store.set(params[0], params[1]);
      return { changes: 1 };
    }
  };

  return { db, store, writes };
}

describe('persistBookingSettings', () => {
  it('writes known booking keys and ignores unrelated app_settings keys', async () => {
    const { db, store, writes } = createHarness({
      on_prem_allowed_ips: '10.0.0.0/8',
      booking_timezone: 'America/Chicago'
    });
    const persistBookingSettings = persistBookingSettingsLoader(db);

    await persistBookingSettings({
      jwt_secret: 'do-not-store',
      on_prem_allowed_ips: '0.0.0.0/0',
      payroll_history_last_sync_status: '{"ok":true}',
      booking_timezone: 'America/Denver',
      booking_intro_text: 'Drop off anytime this week.'
    });

    assert.equal(store.get('booking_timezone'), 'America/Denver');
    assert.equal(store.get('booking_intro_text'), 'Drop off anytime this week.');
    assert.equal(store.get('on_prem_allowed_ips'), '10.0.0.0/8');
    assert.equal(store.has('jwt_secret'), false);
    assert.equal(store.has('payroll_history_last_sync_status'), false);
    assert.deepEqual(
      writes.map((write) => write.params[0]).sort(),
      ['booking_intro_text', 'booking_timezone']
    );
  });

  it('stores booking_enabled as 1 or 0 so the public resolver can read it', async () => {
    const { db, store } = createHarness({ booking_enabled: '0' });
    const persistBookingSettings = persistBookingSettingsLoader(db);

    await persistBookingSettings({ booking_enabled: true });
    assert.equal(store.get('booking_enabled'), '1');

    await persistBookingSettings({ booking_enabled: false });
    assert.equal(store.get('booking_enabled'), '0');
  });

  it('sanitizes structured admin fields and truncates finite numbers before upsert', async () => {
    const { db, store } = createHarness({
      booking_slot_minutes: '30',
      booking_weekly_hours: '{}'
    });
    const persistBookingSettings = persistBookingSettingsLoader(db);

    await persistBookingSettings({
      booking_enabled: true,
      booking_timezone: 'America/Denver',
      booking_slot_minutes: 45.9,
      booking_horizon_days: 14,
      booking_buffer_before_minutes: 10,
      booking_weekly_hours: {
        1: [
          { start: '08:00', end: '17:00' },
          { start: 'nope', end: '17:00' }
        ],
        6: []
      },
      booking_services_checklist: [
        { id: 'oil change', label: '  Oil  ' },
        { id: 'x', label: '   ' }
      ],
      booking_notify_emails: ['  A@Shop.COM ', 'not-an-email', 'a@shop.com', 'bay@shop.com'],
      booking_availability_calendar_ids: ['  primary  ', 'primary', '', 'bay@shop.com'],
      booking_write_calendar_id: 'shop-cal',
      booking_intro_text: 'Book a drop-off.',
      booking_success_message: 'You are booked.'
    });

    assert.equal(store.get('booking_enabled'), '1');
    assert.equal(store.get('booking_timezone'), 'America/Denver');
    assert.equal(store.get('booking_slot_minutes'), '45');
    assert.equal(store.get('booking_horizon_days'), '14');
    assert.equal(store.get('booking_buffer_before_minutes'), '10');
    assert.equal(store.get('booking_write_calendar_id'), 'shop-cal');
    assert.equal(store.get('booking_intro_text'), 'Book a drop-off.');
    assert.equal(store.get('booking_success_message'), 'You are booked.');

    const weekly = JSON.parse(store.get('booking_weekly_hours'));
    assert.deepEqual(weekly['1'], [{ start: '08:00', end: '17:00' }]);
    assert.deepEqual(weekly['6'], []);
    assert.deepEqual(weekly['7'], []);

    assert.deepEqual(JSON.parse(store.get('booking_services_checklist')), [
      { id: 'oil_change', label: 'Oil' }
    ]);
    assert.deepEqual(JSON.parse(store.get('booking_notify_emails')), ['a@shop.com', 'bay@shop.com']);
    assert.deepEqual(JSON.parse(store.get('booking_availability_calendar_ids')), [
      'primary',
      'bay@shop.com'
    ]);
  });

  it('stores null as an empty string and replaces the previous value', async () => {
    const { db, store } = createHarness({
      booking_write_calendar_id: 'old-cal',
      booking_intro_text: 'Old intro'
    });
    const persistBookingSettings = persistBookingSettingsLoader(db);

    await persistBookingSettings({
      booking_write_calendar_id: null,
      booking_intro_text: null
    });

    assert.equal(store.get('booking_write_calendar_id'), '');
    assert.equal(store.get('booking_intro_text'), '');
  });
});
