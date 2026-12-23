import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

const ACTIVE_ADMIN_A = 3;
const ACTIVE_ADMIN_B = 8;
const INACTIVE_ADMIN = 4;
const ACTIVE_EMPLOYEE = 7;
const PAYLOAD = { title: 'Employee Clocked In', body: 'Alex has clocked in' };

const USERS = [
  { id: ACTIVE_ADMIN_A, role: 'admin', is_active: 1 },
  { id: INACTIVE_ADMIN, role: 'admin', is_active: 0 },
  { id: ACTIVE_EMPLOYEE, role: 'employee', is_active: 1 },
  { id: ACTIVE_ADMIN_B, role: 'admin', is_active: 1 },
];

/**
 * Load sendPushToAdmins without importing utils/pushNotifications.js.
 * That module opens SQLite and calls webpush.setVapidDetails at load.
 * The SQL string has no `${`.
 */
function loadSendPushToAdmins(db, sendPushToUser) {
  const src = fs.readFileSync(path.join(here, '../utils/pushNotifications.js'), 'utf8');
  const signature = 'export async function sendPushToAdmins(payload) {';
  const start = src.indexOf(signature);
  if (start < 0) throw new Error(`missing ${signature}`);
  const body = src
    .slice(start, endOfBrace(src, start + signature.length - 1))
    .replace(/^export /m, '');

  if (!body.includes('users') || !body.includes('sendPushToUser')) {
    throw new Error('slice missed the admin lookup or the per-user send');
  }
  if (
    body.includes('sendPushToAll') ||
    body.includes('sendPushToUser(userId') ||
    body.includes('setVapidDetails') ||
    body.includes('push_subscriptions')
  ) {
    throw new Error('slice pulled in neighboring push helpers');
  }

  return new Function('db', 'sendPushToUser', body + '\nreturn sendPushToAdmins;\n')(
    db,
    sendPushToUser
  );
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

function compact(sql) {
  return String(sql).replace(/\s+/g, ' ').trim();
}

function wherePredicates(sql) {
  const where = compact(sql).split(/\bWHERE\b/i)[1];
  if (!where) return [];
  return where
    .split(/\bAND\b/i)
    .map((part) => part.trim())
    .filter(Boolean);
}

function roleConstraint(sql, params) {
  let paramIndex = 0;
  let role;
  let constrained = false;
  for (const pred of wherePredicates(sql)) {
    const param = pred.match(/^(?:\w+\.)?role\s*=\s*\?$/i);
    if (param) {
      role = params[paramIndex++];
      constrained = true;
      continue;
    }
    const literal = pred.match(/^(?:\w+\.)?role\s*=\s*'([^']*)'$/i);
    if (literal) {
      role = literal[1];
      constrained = true;
      continue;
    }
    const marks = pred.match(/\?/g);
    if (marks) paramIndex += marks.length;
  }
  return constrained ? role : undefined;
}

function activeConstraint(sql, params) {
  let paramIndex = 0;
  let allowed;
  for (const pred of wherePredicates(sql)) {
    const marks = pred.match(/\?/g);
    const eqParam = pred.match(/^(?:\w+\.)?is_active\s*=\s*\?$/i);
    if (eqParam) {
      const bound = params[paramIndex];
      allowed = (value) => value === bound || Number(value) === Number(bound);
      paramIndex += 1;
      continue;
    }
    const eqLiteral = pred.match(/^(?:\w+\.)?is_active\s*=\s*(\d+)$/i);
    if (eqLiteral) {
      const expected = Number(eqLiteral[1]);
      allowed = (value) => Number(value) === expected;
      continue;
    }
    const nonzero = pred.match(/^(?:\w+\.)?is_active\s*(?:<>|!=|>)\s*0$/i);
    if (nonzero) {
      allowed = (value) => Number(value) !== 0;
      continue;
    }
    if (marks) paramIndex += marks.length;
  }
  return allowed;
}

function makeDb({ users = USERS, throwOnQuery = false } = {}) {
  const queries = [];
  return {
    queries,
    async allAsync(sql, params = []) {
      queries.push({ sql, params: [...params] });
      if (throwOnQuery) {
        throw new Error('sqlite busy');
      }
      if (!/\busers\b/i.test(sql)) {
        throw new Error(`unexpected table in ${sql}`);
      }
      const role = roleConstraint(sql, params);
      const isActive = activeConstraint(sql, params);
      return users
        .filter((user) => (role === undefined ? true : user.role === role))
        .filter((user) => (isActive ? isActive(user.is_active) : true))
        .map((user) => ({ id: user.id, role: user.role, is_active: user.is_active }));
    },
  };
}

function makeSendPushToUser() {
  const calls = [];
  return {
    calls,
    async sendPushToUser(userId, payload) {
      calls.push({ userId, payload });
    },
  };
}

describe('sendPushToAdmins', () => {
  it('notifies only active admins and skips employees and inactive admins', async () => {
    const db = makeDb();
    const push = makeSendPushToUser();
    const sendPushToAdmins = loadSendPushToAdmins(db, push.sendPushToUser);

    await sendPushToAdmins(PAYLOAD);

    const notified = push.calls.map((call) => call.userId).sort((a, b) => a - b);
    assert.deepEqual(notified, [ACTIVE_ADMIN_A, ACTIVE_ADMIN_B]);
    assert.equal(
      push.calls.every((call) => call.payload === PAYLOAD),
      true
    );
    assert.equal(
      push.calls.some((call) => call.userId === ACTIVE_EMPLOYEE || call.userId === INACTIVE_ADMIN),
      false
    );
    assert.equal(db.queries.length, 1);
    assert.match(db.queries[0].sql, /\busers\b/i);
  });

  it('sends nothing when the admin query returns no rows', async () => {
    const db = makeDb({ users: USERS.filter((user) => user.role !== 'admin' || user.is_active !== 1) });
    const push = makeSendPushToUser();
    const sendPushToAdmins = loadSendPushToAdmins(db, push.sendPushToUser);

    await sendPushToAdmins(PAYLOAD);

    assert.deepEqual(push.calls, []);
  });

  it('sends nothing when the admin query returns null', async () => {
    const db = {
      async allAsync() {
        return null;
      },
    };
    const push = makeSendPushToUser();
    const sendPushToAdmins = loadSendPushToAdmins(db, push.sendPushToUser);

    await sendPushToAdmins(PAYLOAD);

    assert.deepEqual(push.calls, []);
  });

  it('returns without sending when the admin query throws', async () => {
    const db = makeDb({ throwOnQuery: true });
    const push = makeSendPushToUser();
    const sendPushToAdmins = loadSendPushToAdmins(db, push.sendPushToUser);

    await sendPushToAdmins(PAYLOAD);

    assert.deepEqual(push.calls, []);
    assert.equal(db.queries.length, 1);
  });
});
