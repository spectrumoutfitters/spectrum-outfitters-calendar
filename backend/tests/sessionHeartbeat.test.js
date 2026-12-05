import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const originalError = console.error;

/**
 * Load heartbeatSession without importing security.js.
 * That module opens SQLite and the geoip database on import.
 */
function loadHeartbeatSession() {
  const src = fs.readFileSync(path.join(here, '../utils/security.js'), 'utf8');
  const signature = 'export async function heartbeatSession(';
  const start = src.indexOf(signature);
  if (start < 0) throw new Error(`missing ${signature}`);
  const brace = src.indexOf('{', start);
  if (brace < 0) throw new Error('missing heartbeatSession body');
  const body = src.slice(start, endOfBrace(src, brace)).replace(/^export /m, '');

  if (!body.includes('UPDATE') || !body.includes('user_sessions') || !body.includes('last_seen_at')) {
    throw new Error('slice missed the session heartbeat');
  }
  if (
    body.includes('function checkVPN') ||
    body.includes('checkVPNAndNotify') ||
    body.includes('recordLoginEvent') ||
    body.includes('recordLogoutEvent') ||
    body.includes('startSession') ||
    body.includes('endSession') ||
    body.includes('getipintel') ||
    body.includes('geoip')
  ) {
    throw new Error('slice pulled in neighboring security helpers');
  }

  return new Function('db', `${body}\nreturn heartbeatSession;`);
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

const createHeartbeatSession = loadHeartbeatSession();

function sessionDb({ error = null } = {}) {
  const calls = [];
  const db = {
    async runAsync(sql, params) {
      calls.push({ sql, params });
      if (error) throw error;
      if (!sql.includes('UPDATE') || !sql.includes('user_sessions')) {
        throw new Error(`unexpected write: ${sql}`);
      }
      return { changes: 1 };
    },
  };
  return { calls, db };
}

function assertHeartbeatKeepsSessionActive(call, socketId) {
  assert.match(call.sql, /UPDATE\s+user_sessions/i);
  assert.match(call.sql, /last_seen_at\s*=\s*CURRENT_TIMESTAMP/i);
  assert.match(call.sql, /socket_id\s*=\s*\?/i);
  assert.doesNotMatch(call.sql, /\bended_at\b/i);
  assert.doesNotMatch(call.sql, /\bfalse\b/i);
  assert.doesNotMatch(call.sql, /\btrue\b/i);
  assert.equal(call.params.some((value) => typeof value === 'boolean'), false);

  const whereSplit = call.sql.split(/\bWHERE\b/i);
  assert.equal(whereSplit.length, 2);
  const [setClause, whereClause] = whereSplit;
  assert.match(setClause, /last_seen_at\s*=\s*CURRENT_TIMESTAMP/i);
  assert.doesNotMatch(setClause, /\bactive\b/i);

  const literalOne = /\bactive\s*=\s*1\b/.test(whereClause);
  const boundOne = call.params.filter((value) => value === 1).length;
  const whereBindsActive = /\bactive\s*=\s*\?/.test(whereClause);
  assert.ok(
    literalOne || (whereBindsActive && boundOne === 1),
    'only a still-active row may have last_seen_at refreshed'
  );
  assert.equal(call.params.filter((value) => value === 0).length, 0);
  assert.doesNotMatch(call.sql, /\bactive\s*=\s*0\b/i);

  const identity = call.params.filter((value) => value !== 0 && value !== 1);
  assert.deepEqual(identity, [socketId]);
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

describe('heartbeatSession', () => {
  it('refreshes last_seen_at on the still-active row and leaves ended sessions closed', async () => {
    const store = sessionDb();
    const heartbeat = createHeartbeatSession(store.db);

    await heartbeat('sock-live-4');

    assert.equal(store.calls.length, 1);
    assertHeartbeatKeepsSessionActive(store.calls[0], 'sock-live-4');
  });

  it('swallows an update failure so the two-minute heartbeat does not throw on the socket', async () => {
    captureErrors();
    const store = sessionDb({ error: new Error('sqlite busy') });
    const heartbeat = createHeartbeatSession(store.db);

    await assert.doesNotReject(() => heartbeat('sock-live-4'));

    assert.equal(store.calls.length, 1);
    assert.match(store.calls[0].sql, /UPDATE\s+user_sessions/i);
    assert.ok(logged.some((args) => args.map(String).join(' ').includes('sqlite busy')));
  });
});
