import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const originalError = console.error;

/**
 * Load recordLoginEvent without importing security.js.
 * That module opens SQLite and the geoip database on import.
 */
function loadRecordLoginEvent() {
  const src = fs.readFileSync(path.join(here, '../utils/security.js'), 'utf8');
  const signature = 'export async function recordLoginEvent({';
  const start = src.indexOf(signature);
  if (start < 0) throw new Error(`missing ${signature}`);
  const headerEnd = src.indexOf('}) {', start);
  if (headerEnd < 0) throw new Error('missing recordLoginEvent body');
  const body = src.slice(start, endOfBrace(src, headerEnd + 3)).replace(/^export /m, '');

  if (!body.includes('INSERT INTO login_events') || !body.includes('is_vpn') || !body.includes('success ? 1 : 0')) {
    throw new Error('slice missed the login audit insert');
  }
  if (body.includes('function checkVPN') || body.includes('checkVPNAndNotify') || body.includes('getipintel')) {
    throw new Error('slice pulled in the VPN lookup');
  }
  if (body.includes('recordLogoutEvent') || body.includes('startSession') || body.includes('geoip')) {
    throw new Error('slice pulled in neighboring security helpers');
  }

  return new Function('db', `${body}\nreturn recordLoginEvent;`);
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

const createRecordLoginEvent = loadRecordLoginEvent();

function loginDb({ error = null, result = { lastID: 42 } } = {}) {
  const calls = [];
  const db = {
    async runAsync(sql, params) {
      calls.push({ sql, params });
      if (error) throw error;
      if (!sql.includes('INSERT') || !sql.includes('login_events')) {
        throw new Error(`unexpected write: ${sql}`);
      }
      return result;
    },
  };
  return { calls, db };
}

const logged = [];

afterEach(() => {
  console.error = originalError;
  logged.length = 0;
});

function captureErrors() {
  console.error = (...args) => {
    logged.push(args);
  };
}

describe('recordLoginEvent', () => {
  it('stores a successful login as integer flags, leaves is_vpn at 0, and returns the row id', async () => {
    const store = loginDb({ result: { lastID: 42 } });
    const record = createRecordLoginEvent(store.db);

    const id = await record({
      userId: 12,
      username: 'pat',
      success: true,
      reason: null,
      ip: '203.0.113.8',
      forwardedFor: '203.0.113.8, 198.51.100.4',
      userAgent: 'Mozilla/5.0',
      browserGeo: { lat: 0, lng: 0, accuracy: 12 },
      ipGeo: {
        country: 'US',
        region: 'TX',
        city: 'Austin',
        lat: 30.27,
        lng: -97.74,
        source: 'geoip',
      },
      networkOk: true,
      geoOk: true,
      score: 80,
    });

    assert.equal(id, 42);
    assert.equal(store.calls.length, 1);
    const insert = store.calls[0];
    assert.match(insert.sql, /INSERT INTO login_events/);
    assert.equal((insert.sql.match(/\?/g) || []).length, 19);
    assert.match(insert.sql, /is_vpn[\s\S]*VALUES[\s\S]*,\s*0\s*\)/);
    assert.doesNotMatch(insert.sql, /is_vpn\s*=\s*1/);
    assert.deepEqual(insert.params, [
      12,
      'pat',
      1,
      null,
      '203.0.113.8',
      '203.0.113.8, 198.51.100.4',
      'Mozilla/5.0',
      0,
      0,
      12,
      'US',
      'TX',
      'Austin',
      30.27,
      -97.74,
      'geoip',
      1,
      1,
      80,
    ]);
  });

  it('stores a failed login with no user or geo as zeros and nulls', async () => {
    const store = loginDb({ result: { lastID: 9 } });
    const record = createRecordLoginEvent(store.db);

    const id = await record({
      userId: null,
      username: 'ghost',
      success: false,
      reason: 'user_not_found',
      ip: '198.51.100.9',
      forwardedFor: null,
      userAgent: null,
      browserGeo: null,
      ipGeo: undefined,
      networkOk: false,
      geoOk: false,
    });

    assert.equal(id, 9);
    assert.equal(store.calls.length, 1);
    assert.deepEqual(store.calls[0].params, [
      null,
      'ghost',
      0,
      'user_not_found',
      '198.51.100.9',
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      0,
      0,
      0,
    ]);
  });

  it('returns null when the audit insert fails so login can continue', async () => {
    captureErrors();
    const store = loginDb({ error: new Error('sqlite busy') });
    const record = createRecordLoginEvent(store.db);

    const id = await record({
      userId: 4,
      username: 'pat',
      success: true,
      networkOk: true,
      geoOk: true,
      score: 10,
    });

    assert.equal(id, null);
    assert.equal(store.calls.length, 1);
    assert.ok(logged.some((args) => args.map(String).join(' ').includes('sqlite busy')));
  });

  it('returns null without logging when the insert reports no row id', async () => {
    captureErrors();
    const store = loginDb({ result: {} });
    const record = createRecordLoginEvent(store.db);

    const id = await record({
      userId: 4,
      username: 'pat',
      success: true,
      reason: null,
      networkOk: false,
      geoOk: true,
      score: 10,
    });

    assert.equal(id, null);
    assert.deepEqual(logged, []);
  });
});
