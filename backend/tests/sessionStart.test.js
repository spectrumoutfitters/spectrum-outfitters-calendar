import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const originalError = console.error;

/**
 * Load startSession without importing security.js.
 * That module opens SQLite and the geoip database on import.
 */
function loadStartSession() {
  const src = fs.readFileSync(path.join(here, '../utils/security.js'), 'utf8');
  const signature = 'export async function startSession(';
  const start = src.indexOf(signature);
  if (start < 0) throw new Error(`missing ${signature}`);
  const brace = src.indexOf('{', start);
  if (brace < 0) throw new Error('missing startSession body');
  const body = src.slice(start, endOfBrace(src, brace)).replace(/^export /m, '');

  if (!body.includes('INSERT INTO user_sessions') || !body.includes('active') || !/,\s*1\s*\)/.test(body)) {
    throw new Error('slice missed the session insert');
  }
  if (
    body.includes('function checkVPN') ||
    body.includes('checkVPNAndNotify') ||
    body.includes('recordLoginEvent') ||
    body.includes('recordLogoutEvent') ||
    body.includes('endSession') ||
    body.includes('heartbeatSession') ||
    body.includes('getipintel') ||
    body.includes('geoip')
  ) {
    throw new Error('slice pulled in neighboring security helpers');
  }

  return new Function('db', `${body}\nreturn startSession;`);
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

const createStartSession = loadStartSession();

function sessionDb({ error = null, result = { lastID: 42 } } = {}) {
  const calls = [];
  const db = {
    async runAsync(sql, params) {
      calls.push({ sql, params });
      if (error) throw error;
      if (!sql.includes('INSERT') || !sql.includes('user_sessions')) {
        throw new Error(`unexpected write: ${sql}`);
      }
      return result;
    },
  };
  return { calls, db };
}

function assertActiveSessionInsert(call, identity) {
  assert.match(call.sql, /INSERT INTO user_sessions/);
  assert.match(call.sql, /\bactive\b/);
  assert.equal(call.params.some((value) => typeof value === 'boolean'), false);
  assert.doesNotMatch(call.sql, /\btrue\b/i);
  const literalOne = /,\s*1\s*\)/.test(call.sql);
  const boundOne = call.params.length === identity.length + 1 && call.params[identity.length] === 1;
  assert.ok(literalOne || boundOne, 'active must be stored as integer 1');
  assert.deepEqual(call.params, literalOne ? identity : [...identity, 1]);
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

describe('startSession', () => {
  it('inserts an active session row and returns the row id the socket map stores', async () => {
    const store = sessionDb({ result: { lastID: 42 } });
    const start = createStartSession(store.db);

    const id = await start(12, '203.0.113.8', 'Mozilla/5.0', 'sock-1');

    assert.equal(id, 42);
    assert.equal(store.calls.length, 1);
    assertActiveSessionInsert(store.calls[0], [12, '203.0.113.8', 'Mozilla/5.0', 'sock-1']);
  });

  it('stores a missing ip, user agent, and socket id as null and still marks the row active', async () => {
    const store = sessionDb({ result: { lastID: 7 } });
    const start = createStartSession(store.db);

    const id = await start(12, undefined, undefined, undefined);

    assert.equal(id, 7);
    assert.equal(store.calls.length, 1);
    assertActiveSessionInsert(store.calls[0], [12, null, null, null]);
  });

  it('returns null when the insert fails so the socket connection can continue', async () => {
    captureErrors();
    const store = sessionDb({ error: new Error('sqlite busy') });
    const start = createStartSession(store.db);

    const id = await start(12, '203.0.113.8', 'Mozilla/5.0', 'sock-1');

    assert.equal(id, null);
    assert.equal(store.calls.length, 1);
    assert.match(store.calls[0].sql, /INSERT INTO user_sessions/);
    assert.ok(logged.some((args) => args.map(String).join(' ').includes('sqlite busy')));
  });
});
