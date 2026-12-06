import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const originalError = console.error;

/**
 * Load recordLogoutEvent without importing security.js.
 * That module opens SQLite and the geoip database on import.
 * The argument list is destructured, so the body starts at `}) {`.
 */
function loadRecordLogoutEvent() {
  const src = fs.readFileSync(path.join(here, '../utils/security.js'), 'utf8');
  const signature = 'export async function recordLogoutEvent({';
  const start = src.indexOf(signature);
  if (start < 0) throw new Error(`missing ${signature}`);
  const headerEnd = src.indexOf('}) {', start);
  if (headerEnd < 0) throw new Error('missing recordLogoutEvent body');
  const body = src.slice(start, endOfBrace(src, headerEnd + 3)).replace(/^export /m, '');

  if (!body.includes('INSERT INTO logout_events') || !body.includes('CURRENT_TIMESTAMP')) {
    throw new Error('slice missed the logout audit insert');
  }
  if (
    body.includes('function checkVPN') ||
    body.includes('checkVPNAndNotify') ||
    body.includes('recordLoginEvent') ||
    body.includes('startSession') ||
    body.includes('endSession') ||
    body.includes('heartbeatSession') ||
    body.includes('getipintel') ||
    body.includes('geoip')
  ) {
    throw new Error('slice pulled in neighboring security helpers');
  }

  return new Function('db', `${body}\nreturn recordLogoutEvent;`);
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

const createRecordLogoutEvent = loadRecordLogoutEvent();

function logoutDb({ error = null } = {}) {
  const calls = [];
  const db = {
    async runAsync(sql, params) {
      calls.push({ sql, params });
      if (error) throw error;
      if (!sql.includes('INSERT') || !sql.includes('logout_events')) {
        throw new Error(`unexpected write: ${sql}`);
      }
      return { changes: 1 };
    },
  };
  return { calls, db };
}

/**
 * Auth history selects user_id, username, occurred_at, ip, and user_agent
 * from logout_events and sorts that timestamp beside login_events.
 * Column order may change; each value must stay on its own column.
 */
function assertLogoutRow(call, expected) {
  const compact = call.sql.replace(/\s+/g, ' ').trim();
  const matched = compact.match(
    /INSERT\s+INTO\s+logout_events\s*\(([^)]*)\)\s*VALUES\s*\(([^)]*)\)/i
  );
  assert.ok(matched, 'auth history reads a single INSERT INTO logout_events');
  const columns = matched[1].split(',').map((part) => part.trim().toLowerCase());
  const values = matched[2].split(',').map((part) => part.trim());
  assert.equal(columns.length, values.length, 'logout insert columns and values must stay aligned');

  const bindings = {};
  let paramIndex = 0;
  for (let i = 0; i < columns.length; i += 1) {
    if (values[i] === '?') {
      bindings[columns[i]] = call.params[paramIndex];
      paramIndex += 1;
    } else {
      bindings[columns[i]] = values[i];
    }
  }
  assert.equal(paramIndex, call.params.length, 'every bound value must belong to a named column');

  assert.equal(bindings.user_id, expected.userId);
  assert.equal(bindings.username, expected.username);
  assert.match(String(bindings.occurred_at), /^CURRENT_TIMESTAMP$/i);
  assert.equal(bindings.ip, expected.ip);
  assert.equal(bindings.user_agent, expected.userAgent);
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

describe('recordLogoutEvent', () => {
  it('writes the logout row auth history sorts beside logins', async () => {
    const store = logoutDb();
    const record = createRecordLogoutEvent(store.db);

    await record({
      userId: 12,
      username: 'pat',
      ip: '203.0.113.8',
      userAgent: 'Mozilla/5.0',
    });

    assert.equal(store.calls.length, 1);
    assertLogoutRow(store.calls[0], {
      userId: 12,
      username: 'pat',
      ip: '203.0.113.8',
      userAgent: 'Mozilla/5.0',
    });
  });

  it('stores a missing username as an empty string so the NOT NULL column still inserts', async () => {
    const store = logoutDb();
    const record = createRecordLogoutEvent(store.db);

    await record({
      userId: 12,
      username: null,
      ip: null,
    });

    assert.equal(store.calls.length, 1);
    assertLogoutRow(store.calls[0], {
      userId: 12,
      username: '',
      ip: null,
      userAgent: null,
    });
  });

  it('logs an insert failure and resolves so the audit call itself does not reject', async () => {
    captureErrors();
    const store = logoutDb({ error: new Error('sqlite busy') });
    const record = createRecordLogoutEvent(store.db);

    await assert.doesNotReject(() => record({
      userId: 12,
      username: 'pat',
      ip: '203.0.113.8',
      userAgent: 'Mozilla/5.0',
    }));

    assert.equal(store.calls.length, 1);
    assert.match(store.calls[0].sql, /INSERT\s+INTO\s+logout_events/i);
    assert.ok(logged.some((args) => args.map(String).join(' ').includes('sqlite busy')));
  });
});
